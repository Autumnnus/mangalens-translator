import { db } from "@/db";
import { images } from "@/db/schema";
import { createLayout, createRegion } from "@/layout/defaults";
import { PageLayout, pageLayoutSchema, Region } from "@/layout/types";
import { detectTextBlocks } from "@/server/detect/textDetector";
import { resolveAiSettings } from "@/server/llm/settings";
import { createCallBudget } from "@/server/llm/types";
import { combineUsage } from "@/server/llm/usage";
import { loadOriginal, OwnedImage, readDimensions, renderImage, RenderResult, saveLayout } from "@/server/pages/layoutService";
import { AiModelChoice, AiSettings, TranslationSettings, UsageBreakdown, UsageMetadata } from "@/types";
import { calculateUsageCost } from "@/utils/cost";
import { and, desc, eq, isNotNull, lt } from "drizzle-orm";
import { DetectedRegion, readBlocks, ReadBlocksResult } from "./read";
import { translateRegions, translateWithFit } from "./fit";
import { compactStatus, countAttention } from "./regionStatus";
import { shortenItems, StoryPage, TranslationContext } from "./translate";

export { compactStatus, countAttention, translateRegions };

/**
 * The page pipeline:
 *
 *   detect  pixel text detector -> blocks of lettering with exact boxes
 *   read    vision model transcribes each block from its own crop
 *   translate  text model translates every item of the page in one call
 *   render  cleaning + typesetting from the layout document (no model)
 *
 * Coordinates only ever come from pixels; models only supply text. The
 * provider behind each model stage is whatever the user configured.
 *
 * Translation is told how much room each balloon has, and lines that still
 * do not fit get one request for shorter versions (see ./fit).
 *
 * The reading is saved before translation starts (meta.progress "read"), so a
 * failed translation does not throw away a paid reading: the next run starts
 * at translation. Refused or unreadable lines are flagged per region
 * (`region.status`) and the page still completes.
 */

export interface PageSettings {
  ai: AiSettings;
  targetLanguage: string;
  customInstructions?: string;
}

export interface PageOverrides {
  targetLanguage?: string;
  customInstructions?: string;
}

export const resolvePageSettings = (
  stored: Partial<TranslationSettings>,
  overrides: PageOverrides = {},
): PageSettings => ({
  ai: resolveAiSettings(stored),
  targetLanguage: overrides.targetLanguage || stored.targetLanguage || "Turkish",
  customInstructions: overrides.customInstructions ?? stored.customInstructions ?? undefined,
});

export interface CompletedPage {
  render: RenderResult;
  usage: UsageMetadata;
  cost: number;
}

export type PipelineStage = "detecting" | "translating" | "rendering";

/** Progress and cancellation hooks used by the job runner. */
export interface PipelineHooks {
  onStage?: (stage: PipelineStage) => Promise<void> | void;
  /** Returning false aborts before the next paid or destructive step. */
  shouldContinue?: () => Promise<boolean> | boolean;
}

export class PipelineCancelledError extends Error {
  constructor() {
    super("Page job was cancelled");
    this.name = "PipelineCancelledError";
  }
}

const checkpoint = async (hooks: PipelineHooks | undefined, stage: PipelineStage) => {
  if (hooks?.shouldContinue && !(await hooks.shouldContinue())) throw new PipelineCancelledError();
  await hooks?.onStage?.(stage);
};

const boxIou = (a: Region["textBox"], b: Region["textBox"]) => {
  const iw = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const ih = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  const intersection = iw * ih;
  return intersection / Math.max(1, a.w * a.h + b.w * b.h - intersection);
};

/**
 * Manual edits survive re-translation: locked regions from the stored layout
 * are kept and any freshly detected region that overlaps them is dropped.
 */
export const mergeWithLocked = (existing: PageLayout | null, detected: Region[]): Region[] => {
  const locked = existing?.regions.filter((region) => region.locked) || [];
  if (locked.length === 0) return detected;
  const kept = detected.filter(
    (region) => !locked.some((lockedRegion) => boxIou(lockedRegion.textBox, region.textBox) > 0.35),
  );
  return [...locked, ...kept].sort((a, b) => a.order - b.order);
};

export const regionsFromReading = (detected: DetectedRegion[], pageLanguage?: string): Region[] =>
  detected.map((item, index) => ({
    ...createRegion({
      id: `r_${index + 1}`,
      kind: item.kind,
      order: item.order ?? index,
      textBox: item.textBox,
      sourceText: item.sourceText,
      translatedText: "",
      source: "ai",
      confidence: item.confidence,
      textBoxPrecise: true,
      sourceLineHeight: item.lineHeight,
      speaker: item.speaker,
      pageLanguage,
    }),
    status: compactStatus({ reading: item.reading, note: item.note }),
  }));

const STORY_PAGES = 2;
const STORY_LINES_PER_PAGE = 40;
const STORY_LINE_CHARS = 240;

/**
 * The translated pages right before this one in the series, oldest first,
 * so names and forms of address carry across pages. Only their lines: the
 * earlier scene descriptions added little and were the part providers
 * objected to most. Pages translated in parallel with this one are not there
 * yet.
 */
export const loadStoryContext = async (image: Pick<OwnedImage, "id" | "seriesId" | "sequenceNumber">): Promise<StoryPage[]> => {
  const rows = await db
    .select({ layout: images.layout })
    .from(images)
    .where(
      and(
        eq(images.seriesId, image.seriesId),
        lt(images.sequenceNumber, image.sequenceNumber ?? 0),
        isNotNull(images.layout),
      ),
    )
    .orderBy(desc(images.sequenceNumber))
    .limit(STORY_PAGES);
  const clip = (text: string) => (text.length > STORY_LINE_CHARS ? `${text.slice(0, STORY_LINE_CHARS)}...` : text);
  return rows
    .map((row) => pageLayoutSchema.safeParse(row.layout))
    .filter((parsed) => parsed.success)
    .map(({ data }) => ({
      lines: data!.regions
        .filter((region) => region.kind !== "sfx" && region.sourceText.trim() && region.translatedText.trim())
        .slice(0, STORY_LINES_PER_PAGE)
        .map((region) => ({
          speaker: region.speaker,
          source: clip(region.sourceText.trim()),
          translation: clip(region.translatedText.trim()),
        })),
    }))
    .reverse();
};

/** The stored layout as it is now: a retry in the same job must see the reading it saved. */
const loadStoredLayout = async (imageId: string) => {
  const [row] = await db.select({ layout: images.layout }).from(images).where(eq(images.id, imageId)).limit(1);
  const parsed = row?.layout ? pageLayoutSchema.safeParse(row.layout) : null;
  return parsed?.success ? parsed.data : null;
};

/**
 * Provider of the model that answered: the configured fallback when it is
 * that model, otherwise the main choice's provider (the main model itself or
 * one of its siblings there).
 */
const answeringProvider = (model: string, main: AiModelChoice, fallback?: AiModelChoice) =>
  model !== main.model && fallback?.model === model ? fallback.providerId : main.providerId;

const providerName = (ai: AiSettings, providerId: string) =>
  ai.providers.find((provider) => provider.id === providerId)?.name || providerId;

export const translatePage = async ({
  image,
  settings,
  context,
  hooks,
}: {
  image: OwnedImage;
  settings: PageSettings;
  context?: TranslationContext;
  hooks?: PipelineHooks;
}): Promise<CompletedPage> => {
  await checkpoint(hooks, "detecting");
  const original = await loadOriginal(image);
  const { width, height } = await readDimensions(original);
  const usage: UsageBreakdown[] = [];
  // One budget of extra calls for the whole page, reading and translation.
  const budget = createCallBudget();
  const existingLayout = await loadStoredLayout(image.id);
  // Only an explicit "read" marker resumes; a completed page is read again.
  const resumed = existingLayout?.meta.progress === "read" ? existingLayout : null;

  let regions: Region[];
  let scene: string | undefined;
  let readingMeta: PageLayout["meta"]["reading"];
  let detection: { durationMs?: number } = {};
  let reading: Pick<ReadBlocksResult, "model" | "fallbackUsed" | "sourceLanguage">;
  if (resumed) {
    regions = resumed.regions;
    scene = resumed.meta.scene;
    readingMeta = resumed.meta.reading;
    reading = {
      model: readingMeta?.model || settings.ai.reader.model,
      fallbackUsed: !!readingMeta?.fallbackUsed,
      sourceLanguage: readingMeta?.sourceLanguage,
    };
  } else {
    const detected = await detectTextBlocks(original);
    detection = { durationMs: detected.durationMs };
    const read =
      detected.blocks.length > 0
        ? await readBlocks({
            ai: settings.ai,
            original,
            width,
            height,
            blocks: detected.blocks,
            usage,
            adult: !!context?.adult,
            budget,
          })
        : null;
    reading = {
      model: read?.model || settings.ai.reader.model,
      fallbackUsed: !!read?.fallbackUsed,
      sourceLanguage: read?.sourceLanguage,
    };
    // Adult pages are read from crops only and have no scene.
    scene = read?.scene;
    readingMeta = {
      model: reading.model,
      fallbackUsed: reading.fallbackUsed || undefined,
      sourceLanguage: read?.sourceLanguage,
      blocks: detected.blocks.length,
      notText: read?.notText || 0,
      unread: read?.unread || 0,
      cropsOnly: read?.cropsOnly || undefined,
    };
    regions = mergeWithLocked(existingLayout, regionsFromReading(read?.regions || [], read?.sourceLanguage));
  }

  await checkpoint(hooks, "translating");
  const base = {
    source: "ai" as const,
    detector: `ppocr-det+${reading.model}`,
    targetLanguage: settings.targetLanguage,
    scene,
    createdAt: existingLayout?.meta.createdAt,
    reading: readingMeta,
  };
  // Keep the paid reading before the translation call can fail. The page's
  // rendered image and status stay as they are until the render.
  const translatable = regions.some((region) => !region.locked && region.sourceText.trim());
  // A page that is already translated keeps its layout until the new one is
  // complete: a failed re-translation must not leave the editor with a bare
  // reading under the old rendered image.
  const alreadyTranslated = !!existingLayout?.regions.some((region) => region.translatedText.trim());
  if (!resumed && translatable && !alreadyTranslated) {
    await saveLayout(image.id, createLayout(width, height, regions, { ...base, progress: "read" }));
  }

  const translationContext: TranslationContext = {
    ...context,
    sourceLanguage: reading.sourceLanguage || context?.sourceLanguage,
    scene,
    story: context?.story ?? (await loadStoryContext(image)),
  };
  const pending = resumed
    ? {
        ...resumed,
        regions,
        meta: { ...resumed.meta, targetLanguage: settings.targetLanguage, progress: "translated" as const },
      }
    : createLayout(width, height, regions, { ...base, progress: "translated" });
  // Budgets from the balloons, then one shorten round for lines that do not
  // fit; both draw extra calls from the page's budget.
  const translated = await translateWithFit({
    original,
    layout: pending,
    translate: (budgets) => translateRegions({ settings, context: translationContext, regions, usage, budget, budgets }),
    shorten: async (items) =>
      // A job cancelled meanwhile makes no further paid call; the render
      // checkpoint below then aborts.
      hooks?.shouldContinue && !(await hooks.shouldContinue())
        ? null
        : shortenItems({
            ai: settings.ai,
            targetLanguage: settings.targetLanguage,
            customInstructions: settings.customInstructions,
            context: translationContext,
            items,
            usage,
            budget,
          }),
  });
  const layout = translated.layout;

  await checkpoint(hooks, "rendering");
  // The masks found while fitting are reused: the render does not search again.
  const render = await renderImage(image, layout, { apply: true, original, resolutions: translated.resolutions });

  const result = combineUsage(usage, translated.model, reading.fallbackUsed);
  result.processing = {
    requestedPipeline: "ai",
    actualPipeline: "ai",
    detection: {
      provider: "ppocr-det",
      model: "ppocr-v4-det",
      durationMs: detection.durationMs,
      regions: layout.regions.filter((region) => region.sourceText.trim()).length,
    },
    reading: {
      provider: providerName(settings.ai, answeringProvider(reading.model, settings.ai.reader, settings.ai.readerFallback)),
      model: reading.model,
      fallbackUsed: reading.fallbackUsed,
    },
    translation: {
      provider: providerName(settings.ai, answeringProvider(translated.model, settings.ai.translator, settings.ai.translatorFallback)),
      model: translated.model,
      inputMode: "text",
      fallbackUsed: translated.fallbackUsed,
    },
    attention: countAttention(render.layout.regions),
    completedAt: new Date().toISOString(),
  };
  const cost = calculateUsageCost(result);
  await db.update(images).set({ usage: result, cost, updatedAt: new Date() }).where(eq(images.id, image.id));
  return { render, usage: result, cost };
};
