import { FontSet } from "@/layout/fontEngine";
import { PageLayout, Region } from "@/layout/types";
import { CallBudget } from "@/server/llm/types";
import {
  estimateCapacities,
  fitsBetter,
  fitsPoorly,
  measureFits,
} from "@/server/render/capacity";
import { loadServerFonts } from "@/server/render/fonts";
import { RawImage } from "@/server/render/mask";
import { decodeOriginal, MaskResolutions } from "@/server/render/renderPage";
import { AiSettings, UsageBreakdown } from "@/types";
import { compactStatus } from "./regionStatus";
import { ShortenItem, TranslationContext, translateItems } from "./translate";

/**
 * Translation that knows how much room each balloon has:
 *
 *   1. capacity  every region's container is resolved like the renderer
 *                does and the typesetter says how many characters fit;
 *   2. translate the budgets go into the prompt as max_chars;
 *   3. shorten   lines that still overflow or end up clearly too small get
 *                one extra request for shorter versions, kept only where they
 *                fit better.
 *
 * Steps 1 and 3 are best effort: a failure there leaves the page translated
 * without budgets or with its first translation. No database access here, so
 * tests drive it directly.
 */

export interface TranslationSettingsForPage {
  ai: AiSettings;
  targetLanguage: string;
  customInstructions?: string;
}

/**
 * Translates every unlocked region that has source text and records each
 * region's outcome in `status.translation`. A refused or failed region keeps
 * whatever translation it had (empty after a fresh reading).
 */
export const translateRegions = async ({
  settings,
  context,
  regions,
  usage,
  budget,
  budgets,
}: {
  settings: TranslationSettingsForPage;
  context?: TranslationContext;
  regions: Region[];
  usage: UsageBreakdown[];
  budget?: CallBudget;
  /** Characters that fit each region, by id. */
  budgets?: ReadonlyMap<string, number>;
}) => {
  const items = regions
    .filter((region) => !region.locked && region.sourceText.trim())
    .map((region) => ({
      id: region.id,
      kind: region.kind,
      text: region.sourceText,
      speaker: region.speaker,
      maxChars: budgets?.get(region.id),
    }));
  const { translations, outcomes, notes, kinship, model, fallbackUsed } = await translateItems({
    ai: settings.ai,
    targetLanguage: settings.targetLanguage,
    customInstructions: settings.customInstructions,
    context,
    items,
    usage,
    budget,
  });
  return {
    model,
    fallbackUsed,
    regions: regions.map((region) => {
      const outcome = outcomes.get(region.id);
      if (!outcome) return region;
      return {
        ...region,
        translatedText: translations.get(region.id) ?? region.translatedText,
        status: compactStatus({
          reading: region.status?.reading,
          translation: outcome,
          kinship: kinship.get(region.id)?.slice(0, 10),
          note: notes.get(region.id),
        }),
      };
    }),
  };
};

/** Regions the pipeline translates. */
export const translatableIds = (regions: Region[]) =>
  new Set(regions.filter((region) => !region.locked && region.sourceText.trim()).map((region) => region.id));

export interface FitTimings {
  /** Decoding the image, resolving containers and measuring budgets. */
  capacityMs: number;
  /** Planning the translated page (and the shortened one), without painting. */
  fitMs: number;
}

export interface TranslateWithFitResult {
  layout: PageLayout;
  model: string;
  fallbackUsed: boolean;
  /** Masks resolved on the way; pass them to the final render. */
  resolutions?: MaskResolutions;
  budgets: Map<string, number>;
  /** Regions that asked for a shorter line, and the ones that kept it. */
  shortenRequested: string[];
  shortened: string[];
  timings: FitTimings;
}

export const translateWithFit = async ({
  original,
  layout,
  fonts: givenFonts,
  translate,
  shorten,
}: {
  original: Buffer;
  /** The page as read; its regions carry the source text. */
  layout: PageLayout;
  fonts?: FontSet;
  translate: (budgets: Map<string, number>) => Promise<{ regions: Region[]; model: string; fallbackUsed: boolean }>;
  /** One request for shorter lines; null when it could not be made. */
  shorten: (items: ShortenItem[]) => Promise<Map<string, string> | null>;
}): Promise<TranslateWithFitResult> => {
  const timings: FitTimings = { capacityMs: 0, fitMs: 0 };
  let budgets = new Map<string, number>();
  let raw: RawImage | null = null;
  let fonts: FontSet | null = null;
  let resolutions: MaskResolutions | undefined;
  const ids = translatableIds(layout.regions);

  const capacityStarted = Date.now();
  try {
    if (ids.size > 0) {
      fonts = givenFonts ?? (await loadServerFonts());
      raw = (await decodeOriginal(original)).raw;
      resolutions = new Map();
      budgets = estimateCapacities({ raw, layout, fonts, ids, resolutions });
    }
  } catch (error) {
    // Budgets are a refinement: translate without them.
    console.warn("Capacity estimate failed; translating without budgets", error);
    budgets = new Map();
    raw = null;
    resolutions = undefined;
  }
  timings.capacityMs = Date.now() - capacityStarted;

  const translated = await translate(budgets);
  let next: PageLayout = { ...layout, regions: translated.regions };
  const result = (extra: Partial<TranslateWithFitResult> = {}): TranslateWithFitResult => ({
    layout: next,
    model: translated.model,
    fallbackUsed: translated.fallbackUsed,
    resolutions,
    budgets,
    shortenRequested: [],
    shortened: [],
    timings,
    ...extra,
  });
  if (!raw || !fonts || !resolutions) return result();

  let fitStarted = Date.now();
  try {
    const fits = measureFits({ raw, layout: next, fonts, resolutions });
    const candidates: ShortenItem[] = next.regions
      .filter(
        (region) =>
          ids.has(region.id) &&
          !region.locked &&
          !region.hidden &&
          region.style.fontSize === "auto" &&
          // DeepL cannot be asked to shorten; only model translations qualify.
          region.status?.translation === "ok" &&
          region.translatedText.trim() &&
          budgets.has(region.id),
      )
      .filter((region) => {
        const fit = fits.get(region.id);
        return !!fit && fitsPoorly(fit);
      })
      .map((region) => ({
        id: region.id,
        kind: region.kind,
        speaker: region.speaker,
        source: region.sourceText,
        translation: region.translatedText,
        maxChars: budgets.get(region.id)!,
      }));
    timings.fitMs += Date.now() - fitStarted;
    if (candidates.length === 0) return result();

    const shorter = await shorten(candidates);
    const requested = candidates.map((item) => item.id);
    if (!shorter || shorter.size === 0) return result({ shortenRequested: requested });

    fitStarted = Date.now();
    const trial: PageLayout = {
      ...next,
      regions: next.regions.map((region) =>
        shorter.has(region.id) ? { ...region, translatedText: shorter.get(region.id)! } : region,
      ),
    };
    const trialFits = measureFits({ raw, layout: trial, fonts, resolutions });
    // Whether a region shares its container depends on which regions carry
    // text, not on how long it is, so each line is judged on its own.
    const kept = new Set(
      [...shorter.keys()].filter((id) => {
        const before = fits.get(id);
        const after = trialFits.get(id);
        return !!before && !!after && fitsBetter(after, before);
      }),
    );
    timings.fitMs += Date.now() - fitStarted;
    next = {
      ...next,
      regions: next.regions.map((region) =>
        kept.has(region.id)
          ? {
              ...region,
              translatedText: shorter.get(region.id)!,
              status: compactStatus({ ...region.status, shortened: true }),
            }
          : region,
      ),
    };
    return result({ shortenRequested: requested, shortened: [...kept] });
  } catch (error) {
    console.warn("Fit check failed; keeping the first translation", error);
    return result();
  }
};
