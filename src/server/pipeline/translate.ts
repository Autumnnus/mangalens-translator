import { RegionKind } from "@/layout/types";
import { mtConfigured, translateWithDeepl } from "@/server/llm/deepl";
import { isRefusalText } from "@/server/llm/refusal";
import { callModel } from "@/server/llm/run";
import { CallBudget, createCallBudget, isDegradable, ModelCallError } from "@/server/llm/types";
import { AiSettings, UsageBreakdown } from "@/types";
import { kinshipLanguage, kinshipTerms, stillHasKinship } from "@/layout/kinship";

/**
 * Translation stage: text only, one call per page with every item in reading
 * order, so it is cheap to re-run and works with any text model. The model
 * never sees the image; the reader's scene description, the speaker of each
 * line and the pages before this one stand in for it.
 *
 * A refusal does not fail the page. The request is retried without the
 * pipeline's own context (story, scene), then in halves down to single
 * lines, within a small budget of extra calls; what is still refused can go
 * to machine translation and is otherwise left empty and flagged.
 */

export interface TranslationItem {
  id: string;
  kind: RegionKind;
  text: string;
  speaker?: string;
  /** Characters that fit the balloon comfortably, when the renderer could estimate it. */
  maxChars?: number;
}

export interface StoryLine {
  speaker?: string;
  source: string;
  translation: string;
}

/** An earlier, already translated page of the same series. */
export interface StoryPage {
  scene?: string;
  lines: StoryLine[];
}

export interface TranslationContext {
  seriesTitle?: string | null;
  originalTitle?: string | null;
  author?: string | null;
  sourceLanguage?: string | null;
  /** Free-form glossary, e.g. "Kaito -> Kaito (keep)". */
  glossary?: string | null;
  /** The series is marked as verified adult content. */
  adult?: boolean;
  /** What happens on this page, from the reader. */
  scene?: string | null;
  /** Earlier pages, oldest first. */
  story?: StoryPage[];
  /** Lines of this page that are already translated and not being redone. */
  pageLines?: StoryLine[];
}

/** Hearts only exist in the dialogue font; other kinds would render tofu. */
const HEART_KINDS: ReadonlySet<RegionKind> = new Set(["speech", "thought"]);

const formatLine = (line: StoryLine) =>
  `  ${line.speaker ? `[${line.speaker}] ` : ""}${line.source} => ${line.translation}`;

const formatStory = (story: StoryPage[]) =>
  story
    .map((page, index) => {
      const lines = page.lines.map(formatLine);
      return [`Page -${story.length - index}${page.scene ? `: ${page.scene}` : ""}`, ...lines].join("\n");
    })
    .join("\n");

/** Turkish has everyday words for family that are easy to slip into. */
const kinshipAddressHint = (targetLanguage: string) =>
  kinshipLanguage(targetLanguage) === "tr"
    ? ' In Turkish never use "abi", "abla", "ağabey", "anne", "baba", "kardeşim", "teyze", "amca", "dayı", "yenge", "üvey", "oğlum" or "kızım" for these characters; use the name, or "canım", "tatlım", "sevgilim", "bebeğim" where an address is needed.'
    : "";

/**
 * House rule for adult series: no family relationships between characters.
 * It outranks the source, the reader's scene and speakers, earlier pages and
 * the glossary; `kinship.ts` checks the result.
 */
const noKinshipRules = (targetLanguage: string) => [
  "House rule, stronger than the source, the scene, the speaker names, previous pages and the glossary: no family relationships between characters.",
  "- Never call, describe or imply characters as relatives of each other: no words for mother, father, sister, brother, aunt, uncle, cousin, niece, nephew, son, daughter, in-laws or step-family, no \"mommy\"/\"daddy\" as an address, and no romanised honorifics such as onii-chan, onee-san, okaa-san, aniki or imouto.",
  `- A family form of address becomes the character's name when you know it, otherwise a neutral or affectionate address that is natural in ${targetLanguage}, or it is dropped.${kinshipAddressHint(targetLanguage)}`,
  "- A line that only works through a family tie (\"we are siblings\", \"your own son\", \"what would Mom say\", blood, the taboo of it) is rewritten so the characters are unrelated adults, keeping the feeling and the heat. Never mention incest, blood ties or that the act is forbidden because of family.",
  "- Speaker names and the scene may name a relation (\"older sister\", \"mother\"); use them only to tell who is who, never carry the relation into the text. Previously translated pages may still contain family words; do not copy them.",
];

const adultRules = (targetLanguage: string) => [
  "This is an adult (18+) erotic work and the editor has verified that every character is an adult. Localise it as erotica for a native adult reader, not word for word:",
  "- Never soften, censor, euphemise, skip or moralise. Explicit lines stay explicit, crude lines stay crude, tender lines stay tender.",
  `- Do not translate literally. Keep what each line means and where the scene is going, then say it the way the most seductive, arousing ${targetLanguage} erotica would: sensual, hungry, provocative. Flat or stiff source lines may be made hotter and more alive; never invent acts or events that are not there. For example, a literal "It feels good." can become "Mmh... so good... don't stop♥".`,
  `- Use the erotic vocabulary a native adult reader of ${targetLanguage} expects, never clinical or textbook terms.`,
  `- Moans, gasps, panting and cries of pleasure become expressive ${targetLanguage} interjections with stretched vowels, broken words, "..." and "!". Keep hearts (♥) where the source has them, in speech and thought items only.`,
  "- Dirty talk, teasing, begging and confessions should sound seductive and passionate, and follow the escalation of the scene: from teasing to desire to abandon.",
  ...noKinshipRules(targetLanguage),
];

/** Items as the model sees them: the budget goes out as `max_chars`. */
const promptItems = (items: TranslationItem[]) =>
  items.map(({ id, kind, text, speaker, maxChars }) => ({
    id,
    kind,
    text,
    ...(speaker ? { speaker } : {}),
    ...(maxChars ? { max_chars: maxChars } : {}),
  }));

/** Same cleanup for every answer: hearts only where the font has them, one line. */
const cleanTranslation = (kind: RegionKind | undefined, value: unknown) => {
  let text = String(value || "");
  if (kind && !HEART_KINDS.has(kind)) text = text.replace(/[♥♡❤]/g, "");
  return text.replace(/\s+/g, " ").trim();
};

/** Warm enough for lively dialogue, cool enough to keep ids and names stable. */
const TEMPERATURE = 0.45;

const TRANSLATION_SCHEMA = {
  type: "object",
  properties: {
    translations: {
      type: "array",
      items: {
        type: "object",
        properties: { id: { type: "string" }, text: { type: "string" } },
        required: ["id", "text"],
      },
    },
  },
  required: ["translations"],
};

const seriesLines = (context?: TranslationContext) =>
  [
    context?.seriesTitle ? `Series: ${context.seriesTitle}` : "",
    context?.originalTitle ? `Original title: ${context.originalTitle}` : "",
    context?.author ? `Author: ${context.author}` : "",
    context?.sourceLanguage ? `Source language: ${context.sourceLanguage}` : "",
    context?.glossary?.trim() ? `Glossary:\n${context.glossary.trim()}` : "",
  ].filter(Boolean);

export const buildTranslationPrompt = ({
  targetLanguage,
  customInstructions,
  context,
  items,
}: {
  targetLanguage: string;
  customInstructions?: string | null;
  context?: TranslationContext;
  items: TranslationItem[];
}) => {
  const contextLines = seriesLines(context);
  const custom = customInstructions?.trim();
  const story = context?.story?.filter((page) => page.lines.length > 0 || page.scene) || [];

  return [
    `You are an expert manga, comic and webtoon localiser. Translate every item into ${targetLanguage}.`,
    contextLines.length ? contextLines.join("\n") : "",
    story.length
      ? `Earlier pages, already translated (source => translation). Stay consistent with their names, forms of address and voices:\n${formatStory(story)}`
      : "",
    context?.scene?.trim() ? `This page: ${context.scene.trim()}` : "",
    context?.pageLines?.length
      ? `Other lines on this page, already translated (context only; do not return them):\n${context.pageLines.map(formatLine).join("\n")}`
      : "",
    ...(context?.adult ? adultRules(targetLanguage) : []),
    "Rules:",
    "- Translate in context, not line by line. Read the whole page first: who speaks to whom, what just happened, how they relate. Let that decide pronouns, formal or informal address, gender and tone.",
    `- Write the dialogue the way a great scanlation team would: natural, spoken, emotionally alive ${targetLanguage} that sounds as if it had been written in it. Keep the energy of the source: shouts stay loud, whispers stay soft, teasing stays playful, jokes land. Keep stutters, stretched sounds, trailing "..." and "!?" where the source has them.`,
    "- \"speaker\" says who says each line; keep every character's voice and way of speaking consistent. Keep character names consistent; keep honorifics only where natural in the target language.",
    "- Items are in reading order and belong to the same page; a sentence may continue from one balloon into the next.",
    '- "sfx" items are onomatopoeia: give a short target-language sound word, not a description.',
    "- Captions and labels stay concise. Do not add explanations, notes or quotation marks.",
    "- The translation replaces the lettering in the same balloon, so space is limited: prefer natural, compact phrasing over literal, wordy renderings.",
    items.some((item) => item.maxChars)
      ? '- "max_chars" is the room in that balloon, in characters with spaces. Stay within it by phrasing more compactly, never by dropping meaning or leaving the line unfinished; a line that truly cannot be said that briefly may go over. Items without it should stay close to the length of the source.'
      : "",
    "- Return exactly one translation per id. Never merge, split, add or omit items.",
    "- Do not insert line breaks; the typesetter wraps text to the balloon.",
    custom ? `Additional instructions from the editor:\n${custom}` : "",
    `Items:\n${JSON.stringify(promptItems(items))}`,
  ]
    .filter(Boolean)
    .join("\n");
};

export type ItemOutcome = "ok" | "refused" | "failed" | "mt";

export interface TranslateItemsResult {
  translations: Map<string, string>;
  /** Every item's outcome; refused and failed items have no translation. */
  outcomes: Map<string, ItemOutcome>;
  /** Why an item ended refused or failed, short. */
  notes: Map<string, string>;
  /** Adult series: family words still in a translation after the rewrite request, by id. */
  kinship: Map<string, string[]>;
  model: string;
  fallbackUsed: boolean;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export const translateItems = async ({
  ai,
  targetLanguage,
  customInstructions,
  context,
  items,
  usage,
  budget = createCallBudget(),
  mtBaseUrl,
}: {
  ai: AiSettings;
  targetLanguage: string;
  customInstructions?: string | null;
  context?: TranslationContext;
  items: TranslationItem[];
  usage: UsageBreakdown[];
  /** Extra calls for working around refusals; shared with the reading stage. */
  budget?: CallBudget;
  /** Tests point DeepL at a local server. */
  mtBaseUrl?: string;
}): Promise<TranslateItemsResult> => {
  const outcomes = new Map<string, ItemOutcome>();
  const notes = new Map<string, string>();
  const translations = new Map<string, string>();
  if (items.length === 0) {
    return { translations, outcomes, notes, kinship: new Map(), model: ai.translator.model, fallbackUsed: false };
  }
  const kinds = new Map(items.map((item) => [item.id, item.kind]));
  const sources = new Map(items.map((item) => [item.id, item.text]));
  const clean = (id: string, value: unknown) => cleanTranslation(kinds.get(id), value);
  /** Good translations of an answer, and the ids that came back refused or not at all. */
  const read = (answer: unknown, group: TranslationItem[]) => {
    const decoded = (answer || {}) as { translations?: Array<{ id?: unknown; text?: unknown }> };
    const good = new Map<string, string>();
    const refused = new Set<string>();
    const wanted = new Set(group.map((item) => item.id));
    for (const entry of Array.isArray(decoded.translations) ? decoded.translations : []) {
      const id = String(entry?.id || "");
      if (!wanted.has(id) || good.has(id)) continue;
      const text = clean(id, entry.text);
      // An empty line or an apology in place of the line is a quiet refusal,
      // unless the source itself says the same thing.
      if (!text || (isRefusalText(text) && !isRefusalText(sources.get(id) || ""))) refused.add(id);
      else {
        good.set(id, text);
        refused.delete(id);
      }
    }
    return { good, refused };
  };

  let model = ai.translator.model;
  let fallbackUsed = false;
  const request = (group: TranslationItem[], groupContext?: TranslationContext) => ({
    parts: [{ type: "text" as const, text: buildTranslationPrompt({ targetLanguage, customInstructions, context: groupContext, items: group }) }],
    schema: TRANSLATION_SCHEMA,
    temperature: TEMPERATURE,
  });
  const accept = (good: Map<string, string>) => {
    for (const [id, text] of good) {
      translations.set(id, text);
      outcomes.set(id, "ok");
      notes.delete(id);
    }
  };
  const giveUp = (group: TranslationItem[], outcome: "refused" | "failed", note: string) => {
    for (const item of group) {
      outcomes.set(item.id, outcome);
      notes.set(item.id, note.slice(0, 300));
    }
  };

  // The page call: today's request, today's failure behaviour for anything
  // that is not a refusal or an unusable answer.
  let pending: TranslationItem[] = [];
  let pendingFailed: { outcome: "refused" | "failed"; note: string } | null = null;
  try {
    const answer = await callModel({
      ai,
      choice: ai.translator,
      fallback: ai.translatorFallback,
      stage: "translation",
      request: request(items, context),
      usage,
    });
    model = answer.model;
    fallbackUsed = answer.fallbackUsed;
    const { good, refused } = read(answer.json, items);
    accept(good);
    pending = items.filter((item) => !good.has(item.id));
    for (const item of pending) {
      outcomes.set(item.id, refused.has(item.id) ? "refused" : "failed");
      notes.set(item.id, refused.has(item.id) ? "The model returned a refusal or nothing for this line" : "The model left this line out");
    }
  } catch (error) {
    if (!isDegradable(error)) throw error;
    pending = items;
    pendingFailed = { outcome: (error as ModelCallError).blocked ? "refused" : "failed", note: errorText(error) };
    giveUp(items, pendingFailed.outcome, pendingFailed.note);
  }

  // Working around refusals: smaller and plainer requests, each through
  // translator -> fallback, every request drawn from the budget.
  let stopped: unknown = null;
  const settle = async (group: TranslationItem[], groupContext: TranslationContext | undefined, alreadyFailed: boolean) => {
    if (group.length === 0 || stopped) return;
    if (alreadyFailed) {
      if (group.length === 1) return; // outcome and note are already set
      const middle = Math.ceil(group.length / 2);
      await settle(group.slice(0, middle), groupContext, false);
      await settle(group.slice(middle), groupContext, false);
      return;
    }
    try {
      const answer = await callModel({
        ai,
        choice: ai.translator,
        fallback: ai.translatorFallback,
        stage: "translation",
        request: request(group, groupContext),
        usage,
        budget,
      });
      fallbackUsed ||= answer.fallbackUsed;
      const { good, refused } = read(answer.json, group);
      accept(good);
      const rest = group.filter((item) => !good.has(item.id));
      for (const item of rest) {
        outcomes.set(item.id, refused.has(item.id) ? "refused" : "failed");
        notes.set(item.id, refused.has(item.id) ? "The model returned a refusal or nothing for this line" : "The model left this line out");
      }
      // Some lines came through: the rest gets its own request. None did:
      // it is split, unless it is a single line already.
      if (rest.length > 0 && rest.length < group.length) await settle(rest, groupContext, false);
      else if (rest.length > 1) await settle(rest, groupContext, true);
    } catch (error) {
      if (!isDegradable(error)) {
        // Out of budget, quota or a setup problem: no more calls for this page.
        stopped = error;
        const reason = (error as ModelCallError).capped ? "no extra calls left for this page" : errorText(error);
        for (const item of group) notes.set(item.id, `${notes.get(item.id) || "Not translated"}; ${reason}`.slice(0, 300));
        return;
      }
      giveUp(group, (error as ModelCallError).blocked ? "refused" : "failed", errorText(error));
      if (group.length > 1) await settle(group, groupContext, true);
    }
  };

  if (pending.length > 0) {
    // Story and scene are the pipeline's own additions, not the text being
    // translated; a refusal is retried once without them first.
    const refusal = pending.some((item) => outcomes.get(item.id) === "refused");
    const plain =
      refusal && context && (context.story?.length || context.scene?.trim())
        ? { ...context, story: undefined, scene: undefined }
        : null;
    if (plain) await settle(pending, plain, false);
    else await settle(pending, context, !!pendingFailed);
  }

  // The floor: machine translation for whatever is left, in one request.
  const leftovers = items.filter((item) => !translations.has(item.id));
  if (leftovers.length > 0 && mtConfigured(ai.mt)) {
    try {
      const texts = await translateWithDeepl({
        mt: ai.mt,
        texts: leftovers.map((item) => item.text),
        targetLanguage,
        sourceLanguage: context?.sourceLanguage,
        usage,
        baseUrl: mtBaseUrl,
      });
      leftovers.forEach((item, index) => {
        const text = clean(item.id, texts[index]);
        if (!text) return;
        translations.set(item.id, text);
        outcomes.set(item.id, "mt");
      });
    } catch (error) {
      for (const item of leftovers) notes.set(item.id, `${notes.get(item.id) || ""} Machine translation failed: ${errorText(error)}`.trim().slice(0, 300));
    }
  }

  // Nothing translated and the chain ended on quota or an outage: fail as
  // before, so the job can retry later (the reading is already saved).
  if (translations.size === 0 && stopped && !(stopped as ModelCallError).capped) throw stopped;

  // Adult series: lines that still carry a family word get one rewrite
  // request; what it cannot fix is kept and flagged for the editor.
  const kinship = new Map<string, string[]>();
  if (context?.adult) {
    const flagged: KinshipItem[] = [];
    for (const item of items) {
      const text = translations.get(item.id);
      const found = text ? kinshipTerms(text, targetLanguage) : [];
      if (found.length) flagged.push({ id: item.id, kind: item.kind, speaker: item.speaker, source: item.text, translation: text!, found, maxChars: item.maxChars });
    }
    if (flagged.length > 0) {
      const rewritten = stopped
        ? null
        : await rewriteKinship({ ai, targetLanguage, customInstructions, context, items: flagged, usage, budget });
      for (const item of flagged) {
        const text = rewritten?.get(item.id);
        if (text) translations.set(item.id, text);
        else kinship.set(item.id, item.found);
      }
    }
  }

  return { translations, outcomes, notes, kinship, model, fallbackUsed };
};

/** A translation that came out too long for its balloon. */
export interface ShortenItem {
  id: string;
  kind: RegionKind;
  speaker?: string;
  source: string;
  translation: string;
  maxChars: number;
}

export const SHORTEN_MARKER = "These translations are too long for their balloons.";

export const buildShortenPrompt = ({
  targetLanguage,
  customInstructions,
  context,
  items,
}: {
  targetLanguage: string;
  customInstructions?: string | null;
  context?: TranslationContext;
  items: ShortenItem[];
}) => {
  const contextLines = seriesLines(context);
  const custom = customInstructions?.trim();
  return [
    `You are an expert manga, comic and webtoon localiser working in ${targetLanguage}.`,
    contextLines.length ? contextLines.join("\n") : "",
    ...(context?.adult ? adultRules(targetLanguage) : []),
    `${SHORTEN_MARKER} For every item give a shorter ${targetLanguage} version that fits within "max_chars" characters (spaces included) and keeps the meaning and the tone.`,
    "Rules:",
    '- "source" is the original line, "translation" the current one, "speaker" who says it. Keep the speaker\'s voice, the energy of the line and its forms of address.',
    "- Shorten by rephrasing: simpler and fewer words, natural contractions, no filler. Never drop what the line means, never leave it unfinished, never add anything.",
    "- If a line truly cannot be said within max_chars, give the shortest natural version.",
    "- Return exactly one translation per id. Do not insert line breaks.",
    custom ? `Additional instructions from the editor:\n${custom}` : "",
    `Items:\n${JSON.stringify(
      items.map(({ id, kind, speaker, source, translation, maxChars }) => ({
        id,
        kind,
        ...(speaker ? { speaker } : {}),
        source,
        translation,
        max_chars: maxChars,
      })),
    )}`,
  ]
    .filter(Boolean)
    .join("\n");
};

/**
 * One request for shorter versions of the lines that did not fit. It draws
 * from the page's budget of extra calls and is never retried, split or
 * escalated: on a refusal, an error, quota or an empty budget it returns
 * null and the page keeps its first translation. Answers that are empty,
 * read as a refusal or are not shorter are left out.
 */
export const shortenItems = async ({
  ai,
  targetLanguage,
  customInstructions,
  context,
  items,
  usage,
  budget,
}: {
  ai: AiSettings;
  targetLanguage: string;
  customInstructions?: string | null;
  context?: TranslationContext;
  items: ShortenItem[];
  usage: UsageBreakdown[];
  budget: CallBudget;
}): Promise<Map<string, string> | null> => {
  if (items.length === 0) return null;
  try {
    const answer = await callModel({
      ai,
      choice: ai.translator,
      fallback: ai.translatorFallback,
      stage: "translation",
      request: {
        parts: [{ type: "text", text: buildShortenPrompt({ targetLanguage, customInstructions, context, items }) }],
        schema: TRANSLATION_SCHEMA,
        temperature: TEMPERATURE,
      },
      usage,
      budget,
    });
    const byId = new Map(items.map((item) => [item.id, item]));
    const decoded = (answer.json || {}) as { translations?: Array<{ id?: unknown; text?: unknown }> };
    const shorter = new Map<string, string>();
    for (const entry of Array.isArray(decoded.translations) ? decoded.translations : []) {
      const item = byId.get(String(entry?.id || ""));
      if (!item || shorter.has(item.id)) continue;
      const text = cleanTranslation(item.kind, entry.text);
      if (!text || (isRefusalText(text) && !isRefusalText(item.source))) continue;
      if (Array.from(text).length >= Array.from(item.translation).length) continue;
      // A shorter line must not bring a family word back.
      if (context?.adult && kinshipTerms(text, targetLanguage).some((term) => !stillHasKinship(item.translation, [term]))) continue;
      shorter.set(item.id, text);
    }
    return shorter;
  } catch (error) {
    console.warn("Shorten round skipped:", errorText(error).slice(0, 200));
    return null;
  }
};

/** A translation that still names a family relation between characters. */
export interface KinshipItem {
  id: string;
  kind: RegionKind;
  speaker?: string;
  source: string;
  translation: string;
  /** The family words found in it. */
  found: string[];
  maxChars?: number;
}

export const KINSHIP_MARKER = "These translations still name or imply a family relationship between characters.";

export const buildKinshipPrompt = ({
  targetLanguage,
  customInstructions,
  context,
  items,
}: {
  targetLanguage: string;
  customInstructions?: string | null;
  context?: TranslationContext;
  items: KinshipItem[];
}) => {
  const contextLines = seriesLines(context);
  const custom = customInstructions?.trim();
  return [
    `You are an expert manga, comic and webtoon localiser working in ${targetLanguage}.`,
    contextLines.length ? contextLines.join("\n") : "",
    ...adultRules(targetLanguage),
    `${KINSHIP_MARKER} Rewrite every item in ${targetLanguage} so that it follows the house rule above.`,
    "Rules:",
    '- "source" is the original line, "translation" the current one, "speaker" who says it and "found" the family words in it. Remove those words and any family meaning: use the character\'s name, a neutral or affectionate address, or nothing.',
    "- Keep everything else: what the line says, its heat, the speaker's voice and roughly its length (within \"max_chars\" where given).",
    "- Return exactly one translation per id. Do not insert line breaks.",
    custom ? `Additional instructions from the editor:\n${custom}` : "",
    `Items:\n${JSON.stringify(
      items.map(({ id, kind, speaker, source, translation, found, maxChars }) => ({
        id,
        kind,
        ...(speaker ? { speaker } : {}),
        source,
        translation,
        found,
        ...(maxChars ? { max_chars: maxChars } : {}),
      })),
    )}`,
  ]
    .filter(Boolean)
    .join("\n");
};

/**
 * One request to rewrite lines that still carry a family word. Like the
 * shorten round it draws from the page's budget and is never retried; on any
 * failure it returns null. Answers that are empty, read as a refusal or still
 * contain a family word are left out.
 */
export const rewriteKinship = async ({
  ai,
  targetLanguage,
  customInstructions,
  context,
  items,
  usage,
  budget,
}: {
  ai: AiSettings;
  targetLanguage: string;
  customInstructions?: string | null;
  context?: TranslationContext;
  items: KinshipItem[];
  usage: UsageBreakdown[];
  budget: CallBudget;
}): Promise<Map<string, string> | null> => {
  if (items.length === 0) return null;
  try {
    const answer = await callModel({
      ai,
      choice: ai.translator,
      fallback: ai.translatorFallback,
      stage: "translation",
      request: {
        parts: [{ type: "text", text: buildKinshipPrompt({ targetLanguage, customInstructions, context, items }) }],
        schema: TRANSLATION_SCHEMA,
        temperature: TEMPERATURE,
      },
      usage,
      budget,
    });
    const byId = new Map(items.map((item) => [item.id, item]));
    const decoded = (answer.json || {}) as { translations?: Array<{ id?: unknown; text?: unknown }> };
    const rewritten = new Map<string, string>();
    for (const entry of Array.isArray(decoded.translations) ? decoded.translations : []) {
      const item = byId.get(String(entry?.id || ""));
      if (!item || rewritten.has(item.id)) continue;
      const text = cleanTranslation(item.kind, entry.text);
      if (!text || (isRefusalText(text) && !isRefusalText(item.source))) continue;
      if (kinshipTerms(text, targetLanguage).length > 0) continue;
      rewritten.set(item.id, text);
    }
    return rewritten;
  } catch (error) {
    console.warn("Kinship rewrite skipped:", errorText(error).slice(0, 200));
    return null;
  }
};
