import { catalogModel } from "@/lib/aiCatalog";
import { Box, RegionKind, REGION_KINDS } from "@/layout/types";
import { TextBlock } from "@/server/detect/textDetector";
import { callModel } from "@/server/llm/run";
import { CallBudget, createCallBudget, isDegradable, ModelCallError, ModelRequest, MessagePart } from "@/server/llm/types";
import { AiModelChoice, AiSettings, UsageBreakdown } from "@/types";
import sharp from "sharp";

/** Known text-only models are never sent page images; unknown ids are trusted. */
const canReadImages = (choice?: AiModelChoice) => !!choice && catalogModel(choice.model)?.vision !== false;

/**
 * Reading stage. The local detector has already found every block of
 * lettering; a vision model only transcribes and classifies them. It gets
 * the whole page with numbered boxes (for context: balloon shapes, reading
 * order, sound effects) and then every block as its own close-up crop, in
 * order, each introduced by its number. The text is read from the crop, so
 * the answer cannot drift to a neighbouring box, and small lettering is
 * legible because crops are upscaled. Coordinates never come from the model.
 *
 * Adult series send the crops only: the full page is what content filters
 * object to, and the lettering is all the translator needs. Other series fall
 * back to crops only when the page is refused. A refused crop request is
 * split in halves down to single crops, so only the refused blocks stay
 * unread; blocks the reader skips quietly become unread regions too.
 */

export interface DetectedRegion {
  kind: RegionKind;
  /** Where the source text sits, in original image pixels. */
  textBox: Box;
  sourceText: string;
  confidence: number;
  order: number;
  /** Median height of the block's detector lines. */
  lineHeight?: number;
  /** The box comes from the pixel detector (always true for this stage). */
  precise?: boolean;
  /** Who says it: a name or a short visual description. */
  speaker?: string;
  /** model / fallback: which reader read it; unread: no text came back (empty sourceText). */
  reading?: "model" | "fallback" | "unread";
  /** Why a block is unread. */
  note?: string;
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

const normalizeConfidence = (value: unknown) => {
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric)) return 0.5;
  return clamp(numeric > 1 ? numeric / 100 : numeric, 0, 1);
};

const cleanLine = (value: unknown, max: number) => {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return text ? text.slice(0, max) : undefined;
};

const isKind = (value: unknown): value is RegionKind =>
  typeof value === "string" && (REGION_KINDS as readonly string[]).includes(value);

const OVERLAY_MAX_EDGE = 1568;
const OVERLAY_MIN_EDGE = 1400;

export interface NumberedOverlay {
  base64: string;
  mimeType: "image/jpeg";
  width: number;
  height: number;
}


const intersection = (a: Box, b: Box) =>
  Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) *
  Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

/**
 * Where a box's number badge goes: the first spot around the box that covers
 * no other box and no earlier badge. A badge on top of a neighbour's
 * lettering hides that text from the model and makes it pair the text with
 * the wrong number.
 */
const placeBadge = (
  box: Box,
  size: { w: number; h: number },
  gap: number,
  others: Box[],
  page: { w: number; h: number },
): Box => {
  const { w, h } = size;
  const candidates: Box[] = [
    { x: box.x - gap, y: box.y - h - gap, w, h },
    { x: box.x - gap, y: box.y + box.h + gap, w, h },
    { x: box.x - w - gap, y: box.y, w, h },
    { x: box.x + box.w + gap, y: box.y, w, h },
    { x: box.x + box.w - w + gap, y: box.y - h - gap, w, h },
    { x: box.x + box.w - w + gap, y: box.y + box.h + gap, w, h },
  ].map((candidate) => ({
    ...candidate,
    x: clamp(candidate.x, 0, page.w - w),
    y: clamp(candidate.y, 0, page.h - h),
  }));
  let best = candidates[0];
  let bestOverlap = Infinity;
  for (const candidate of candidates) {
    const overlap = others.reduce((sum, other) => sum + intersection(candidate, other), 0);
    if (overlap === 0) return candidate;
    if (overlap < bestOverlap) {
      best = candidate;
      bestOverlap = overlap;
    }
  }
  return best;
};

/** Draws numbered boxes on an upscaled copy of the page. */
export const buildNumberedOverlay = async (
  original: Buffer,
  width: number,
  height: number,
  blocks: TextBlock[],
): Promise<NumberedOverlay> => {
  const longEdge = Math.max(width, height);
  const target = longEdge < OVERLAY_MIN_EDGE ? OVERLAY_MIN_EDGE : Math.min(longEdge, OVERLAY_MAX_EDGE);
  const scale = target / longEdge;
  const outW = Math.round(width * scale);
  const outH = Math.round(height * scale);
  const stroke = Math.max(2, Math.round(outW / 500));
  const fontSize = Math.max(14, Math.round(outW / 45));
  const boxes = blocks.map((block) => ({
    x: block.box.x * scale,
    y: block.box.y * scale,
    w: block.box.w * scale,
    h: block.box.h * scale,
  }));
  const placed: Box[] = [];
  const shapes = boxes
    .map((box, index) => {
      const label = String(index + 1);
      const badge = placeBadge(
        box,
        { w: fontSize * (0.65 * label.length + 0.5), h: fontSize * 1.2 },
        stroke,
        [...boxes.filter((_, other) => other !== index), ...placed],
        { w: outW, h: outH },
      );
      placed.push(badge);
      return [
        `<rect x="${box.x}" y="${box.y}" width="${box.w}" height="${box.h}" fill="none" stroke="#ff2020" stroke-width="${stroke}"/>`,
        `<rect x="${badge.x}" y="${badge.y}" width="${badge.w}" height="${badge.h}" fill="#ff2020"/>`,
        `<text x="${badge.x + badge.w / 2}" y="${badge.y + badge.h * 0.78}" font-family="Arial, Helvetica, sans-serif" font-weight="700" font-size="${fontSize}" fill="#ffffff" text-anchor="middle">${label}</text>`,
      ].join("");
    })
    .join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${outW}" height="${outH}">${shapes}</svg>`;
  const image = await sharp(original, { limitInputPixels: 120_000_000 })
    .rotate()
    .resize(outW, outH, { fit: "fill", kernel: "lanczos3" })
    .flatten({ background: "#ffffff" })
    .composite([{ input: Buffer.from(svg), top: 0, left: 0 }])
    .jpeg({ quality: 88, mozjpeg: true })
    .toBuffer();
  return { base64: image.toString("base64"), mimeType: "image/jpeg", width: outW, height: outH };
};

export interface ReadResult {
  regions: DetectedRegion[];
  hasText: boolean;
  pageConfidence: number;
  sourceLanguage?: string;
  /** What happens on the page, for the translator, which never sees the image. */
  scene?: string;
  /** Blocks the reader called artwork or stray marks. */
  notText: number;
  /** Blocks that came back without text (skipped, empty or refused). */
  unread: number;
}

/** Per-block facts the reading calls collected, for parseReadAnswer. */
export interface ReadProvenance {
  /** Which model answered for a block (1-based index). */
  origins?: Map<number, "model" | "fallback">;
  /** Blocks whose request was refused or failed, with the reason. */
  failed?: Map<number, string>;
}

const unionBox = (a: Box, b: Box): Box => {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x,
    y,
    w: Math.max(a.x + a.w, b.x + b.w) - x,
    h: Math.max(a.y + a.h, b.y + b.h) - y,
  };
};

/**
 * Geometry guard for merges: two blocks can only share a balloon when they are
 * stacked closely and overlap horizontally. This stops the model from fusing a
 * sentence that continues in a neighbouring balloon.
 */
const blocksAdjacent = (a: TextBlock, b: TextBlock) => {
  const lineHeight = Math.min(
    ...[...a.lines, ...b.lines].map((line) => line.box.h),
  );
  const overlapX =
    Math.max(0, Math.min(a.box.x + a.box.w, b.box.x + b.box.w) - Math.max(a.box.x, b.box.x)) /
    Math.max(1, Math.min(a.box.w, b.box.w));
  const gapY = Math.max(0, Math.max(a.box.y, b.box.y) - Math.min(a.box.y + a.box.h, b.box.y + b.box.h));
  return overlapX >= 0.3 && gapY <= lineHeight * 1.6;
};

/**
 * Rough number of characters a block's lines can hold. A caps line holds
 * about 2.3 characters per unit of length/thickness of its (unclipped) box;
 * square CJK glyphs hold fewer, so their text never looks too long.
 */
const blockCapacity = (block: TextBlock) =>
  block.lines.reduce(
    (sum, line) =>
      sum + Math.max(line.box.w, line.box.h) / Math.max(1, Math.min(line.box.w, line.box.h)),
    0,
  ) * 2.3;

const blockGap = (a: Box, b: Box) =>
  Math.max(
    Math.max(0, Math.max(a.x, b.x) - Math.min(a.x + a.w, b.x + b.w)),
    Math.max(0, Math.max(a.y, b.y) - Math.min(a.y + a.h, b.y + b.h)),
  );

type ReadDraft = {
  indices: number[];
  kind: RegionKind;
  texts: Map<number, string>;
  confidence: number;
  order: number;
  speaker?: string;
};

/**
 * Weaker models sometimes give a text to the wrong number, usually a stray
 * box (hatching, a speck) right next to the real one. When a single-box text
 * is far too long for its box and a neighbouring box that received no text
 * fits it, the text moves there. Mutates the drafts.
 */
const repairMisnumberedTexts = (drafts: Map<number, ReadDraft>, blocks: TextBlock[]) => {
  const claimed = new Set([...drafts.values()].flatMap((draft) => draft.indices));
  for (const draft of drafts.values()) {
    if (draft.indices.length !== 1) continue;
    const index = draft.indices[0];
    const text = draft.texts.get(index) || "";
    const block = blocks[index - 1];
    const fit = text.length / Math.max(1, blockCapacity(block));
    if (fit <= 3) continue;
    const lineHeight = Math.max(...block.lines.map((line) => Math.min(line.box.w, line.box.h)));
    let best: { index: number; score: number } | null = null;
    blocks.forEach((candidate, position) => {
      const candidateIndex = position + 1;
      if (claimed.has(candidateIndex)) return;
      if (blockGap(block.box, candidate.box) > lineHeight * 3) return;
      const candidateFit = text.length / Math.max(1, blockCapacity(candidate));
      if (candidateFit < 0.35 || candidateFit > 2.5) return;
      const score = Math.abs(Math.log(candidateFit));
      if (!best || score < best.score) best = { index: candidateIndex, score };
    });
    if (!best) continue;
    const target = (best as { index: number }).index;
    claimed.delete(index);
    claimed.add(target);
    draft.indices = [target];
    draft.texts = new Map([[target, text]]);
  }
};

/**
 * Turns the model's per-box answers into regions with the detector's boxes.
 * A block the answer does not account for (no text and not marked
 * is_text:false) becomes an unread region with empty source text, so a quiet
 * refusal shows up instead of vanishing.
 */
export const parseReadAnswer = (answer: unknown, blocks: TextBlock[], provenance: ReadProvenance = {}): ReadResult => {
  type RawItem = {
    index?: unknown;
    is_text?: unknown;
    kind?: unknown;
    text?: unknown;
    same_balloon_as?: unknown;
    confidence?: unknown;
    speaker?: unknown;
  };
  const decoded = (answer || {}) as {
    has_text?: unknown;
    page_confidence?: unknown;
    source_language?: unknown;
    scene?: unknown;
    items?: RawItem[];
  };
  const items = Array.isArray(decoded.items) ? decoded.items : [];

  const drafts = new Map<number, ReadDraft>(); // keyed by root index
  const rootOf = new Map<number, number>();
  const resolveRoot = (index: number): number => {
    let current = index;
    const seen = new Set<number>();
    while (rootOf.has(current) && !seen.has(current)) {
      seen.add(current);
      current = rootOf.get(current)!;
    }
    return current;
  };

  const notText = new Set<number>();
  const answered = new Set<number>();
  items.forEach((item, position) => {
    const index = Number(item?.index);
    if (!Number.isInteger(index) || index < 1 || index > blocks.length) return;
    if (item?.is_text === false) {
      notText.add(index);
      return;
    }
    const textValue = String(item?.text || "").replace(/\s+/g, " ").trim();
    if (!textValue) return;
    answered.add(index);
    const merge = Number(item?.same_balloon_as);
    if (
      Number.isInteger(merge) &&
      merge >= 1 &&
      merge <= blocks.length &&
      merge !== index &&
      blocksAdjacent(blocks[index - 1], blocks[merge - 1]) &&
      // The detector saw an outline between these two: different balloons.
      !blocks[index - 1].separatedFrom?.includes(merge - 1)
    ) {
      rootOf.set(index, merge);
    }
    const root = resolveRoot(index);
    const draft = drafts.get(root) || {
      indices: [],
      kind: isKind(item?.kind) ? item.kind : "speech",
      texts: new Map<number, string>(),
      confidence: normalizeConfidence(item?.confidence),
      order: position,
    };
    draft.indices.push(index);
    draft.texts.set(index, textValue);
    draft.confidence = Math.min(draft.confidence, normalizeConfidence(item?.confidence));
    draft.speaker ||= cleanLine(item?.speaker, 120);
    drafts.set(root, draft);
  });

  repairMisnumberedTexts(drafts, blocks);

  // A merge target may have been listed after its parts; fold drafts whose
  // root got remapped.
  const regions: DetectedRegion[] = [];
  const consumed = new Set<number>();
  const sortedDrafts = [...drafts.entries()].sort((a, b) => a[1].order - b[1].order);
  for (const [root, draft] of sortedDrafts) {
    if (consumed.has(root)) continue;
    const indices = [...new Set(draft.indices)];
    let box: Box | null = null;
    for (const index of indices) {
      box = box ? unionBox(box, blocks[index - 1].box) : blocks[index - 1].box;
      consumed.add(index);
    }
    if (!box) continue;
    const orderedIndices = [...indices].sort((a, b) => blocks[a - 1].box.y - blocks[b - 1].box.y);
    // The short side of a line box is its glyph height; for vertical lines
    // the long side is the column length.
    const lineHeights = indices
      .flatMap((index) => blocks[index - 1].lines.map((line) => Math.min(line.box.w, line.box.h)))
      .sort((a, b) => a - b);
    regions.push({
      kind: draft.kind,
      textBox: box,
      sourceText: orderedIndices.map((index) => draft.texts.get(index) || "").filter(Boolean).join(" "),
      confidence: draft.confidence,
      order: regions.length,
      precise: true,
      lineHeight: lineHeights[Math.floor(lineHeights.length / 2)],
      speaker: draft.speaker,
      reading: indices.some((index) => provenance.origins?.get(index) === "fallback") ? "fallback" : "model",
    });
  }

  // Blocks with no answer at all: kept as unread regions (never cleaned or
  // typeset while they have no translation). A block whose text moved to a
  // neighbour (repairMisnumberedTexts) was answered and is not unread.
  let unread = 0;
  blocks.forEach((block, position) => {
    const index = position + 1;
    if (consumed.has(index) || answered.has(index) || notText.has(index)) return;
    unread += 1;
    const lineHeights = block.lines.map((line) => Math.min(line.box.w, line.box.h)).sort((a, b) => a - b);
    const failure = provenance.failed?.get(index);
    regions.push({
      kind: "speech",
      textBox: block.box,
      sourceText: "",
      confidence: 0,
      order: regions.length,
      precise: true,
      lineHeight: lineHeights[Math.floor(lineHeights.length / 2)],
      reading: "unread",
      note: (failure ? `Not read: ${failure}` : "The reader returned no text for this block").slice(0, 300),
    });
  });

  const sourceLanguage =
    typeof decoded.source_language === "string" && decoded.source_language.trim()
      ? decoded.source_language.trim().slice(0, 16)
      : undefined;
  return {
    regions,
    hasText: decoded.has_text === true || regions.length > 0,
    pageConfidence: normalizeConfidence(decoded.page_confidence),
    sourceLanguage,
    scene: cleanLine(decoded.scene, 1500),
    notText: notText.size,
    unread,
  };
};


// ---------------------------------------------------------------------------
// Crops

const CROP_MAX_EDGE = 900;
/** Glyph line height the model sees in a crop. */
const CROP_LINE_TARGET = 44;

/** One close-up per block, upscaled so its lettering is comfortably legible. */
export const buildBlockCrops = async (original: Buffer, width: number, height: number, blocks: TextBlock[]) => {
  const page = sharp(original, { limitInputPixels: 120_000_000 }).rotate().flatten({ background: "#ffffff" });
  const decoded = await page.png().toBuffer();
  return Promise.all(
    blocks.map(async (block) => {
      const margin = Math.max(6, Math.min(block.box.w, block.box.h) * 0.25);
      const left = Math.max(0, Math.floor(block.box.x - margin));
      const top = Math.max(0, Math.floor(block.box.y - margin));
      const right = Math.min(width, Math.ceil(block.box.x + block.box.w + margin));
      const bottom = Math.min(height, Math.ceil(block.box.y + block.box.h + margin));
      const w = Math.max(1, right - left);
      const h = Math.max(1, bottom - top);
      const lineHeight = Math.min(...block.lines.map((line) => Math.min(line.box.w, line.box.h)));
      const scale = clamp(CROP_LINE_TARGET / Math.max(1, lineHeight), 1, 4);
      const outScale = Math.min(scale, CROP_MAX_EDGE / Math.max(w, h));
      const crop = await sharp(decoded)
        .extract({ left, top, width: w, height: h })
        .resize(Math.max(1, Math.round(w * outScale)), Math.max(1, Math.round(h * outScale)), {
          kernel: "lanczos3",
        })
        .jpeg({ quality: 90 })
        .toBuffer();
      return crop.toString("base64");
    }),
  );
};

export const READ_SYSTEM = [
  "You transcribe lettering in comic, manga and webtoon pages for a translation tool.",
  "You never translate or censor; you copy the text exactly as printed, moans, stutters and hearts included.",
].join(" ");

export const buildReadInstructions = (count: number) =>
  [
    `The first image is the whole page with ${count} numbered red boxes, one per detected block of lettering. It is only context: balloon shapes, speakers, reading order.`,
    `After it come ${count} close-up crops, one per box, each introduced by "Crop N". Crop N shows box N; read its text from the crop, not from the page.`,
    "Return one item per crop:",
    "- index: the crop number N.",
    "- is_text: false when the crop has no readable lettering (artwork, texture, a stray mark, censor bars). Otherwise true.",
    '- kind: "speech" (spoken balloon), "thought" (cloud or dashed balloon), "caption" (narration box), "sfx" (onomatopoeia drawn as artwork), "label" (signs, screens, notes).',
    "- text: the exact lettering of that box only, lines joined with single spaces, punctuation kept. Read vertical Japanese top-to-bottom, right-to-left. A crop may show pieces of neighbouring balloons at its edges; ignore them.",
    "- same_balloon_as: only when this box and another box lie inside the very same balloon outline (the detector split one balloon), that box's number. A sentence continuing in another balloon is not the same balloon.",
    "- speaker: who says or thinks it. Use a name when the page shows one, otherwise a short visual tag (\"blonde woman\", \"man in glasses\") and keep the same tag for the same character on this page. \"narrator\" for captions; empty for sfx and labels.",
    "- confidence: 0-100.",
    "List items in the natural reading order of the page (right-to-left for manga).",
    'Also give has_text, page_confidence (0-100) and source_language as a BCP-47 tag such as "ja", "en" or "ko".',
    "Finally give scene: two or three plain English sentences on what happens on this page: who is present, how they relate, the mood, and what they are doing, intimate or sexual acts included on adult pages. The translator never sees the image, so this is its only picture of the scene; describe, do not judge.",
  ].join("\n");

export const READ_SCHEMA = {
  type: "object",
  properties: {
    has_text: { type: "boolean" },
    page_confidence: { type: "integer" },
    source_language: { type: "string" },
    scene: { type: "string" },
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          index: { type: "integer" },
          is_text: { type: "boolean" },
          kind: { type: "string", enum: [...REGION_KINDS] },
          text: { type: "string" },
          same_balloon_as: { type: "integer" },
          speaker: { type: "string" },
          confidence: { type: "integer" },
        },
        required: ["index", "is_text", "kind", "text", "speaker", "confidence"],
      },
    },
  },
  required: ["has_text", "page_confidence", "scene", "items"],
};

/** The request for a page; exported so previews and tests can inspect it. */
export const buildReadRequest = async (
  original: Buffer,
  width: number,
  height: number,
  blocks: TextBlock[],
  crops?: string[],
): Promise<ModelRequest> => {
  const overlay = await buildNumberedOverlay(original, width, height, blocks);
  const cropImages = crops || (await buildBlockCrops(original, width, height, blocks));
  const parts: MessagePart[] = [
    { type: "text", text: buildReadInstructions(blocks.length) },
    { type: "image", mimeType: "image/jpeg", data: overlay.base64 },
  ];
  cropImages.forEach((data, index) => {
    parts.push({ type: "text", text: `Crop ${index + 1}` });
    parts.push({ type: "image", mimeType: "image/jpeg", data });
  });
  return { system: READ_SYSTEM, parts, schema: READ_SCHEMA, temperature: 0.1, maxOutputTokens: 8192 };
};

export const buildCropInstructions = (count: number) =>
  [
    `You get ${count} close-up crop${count === 1 ? "" : "s"} of lettering from one comic page, each introduced by "Crop N", where N is the block's number on the page (numbers may skip).`,
    "Return one item per crop:",
    "- index: the crop number N.",
    "- is_text: false when the crop has no readable lettering (artwork, texture, a stray mark, censor bars). Otherwise true.",
    '- kind: "speech" (spoken balloon), "thought" (cloud or dashed balloon), "caption" (narration box), "sfx" (onomatopoeia drawn as artwork), "label" (signs, screens, notes).',
    "- text: the exact lettering of that crop only, lines joined with single spaces, punctuation kept. Read vertical Japanese top-to-bottom, right-to-left. A crop may show pieces of neighbouring balloons at its edges; ignore them.",
    "- same_balloon_as: only when this crop and another crop show the very same balloon (the detector split one balloon), that crop's number.",
    "- speaker: optional; a name only when the crop itself shows one.",
    "- confidence: 0-100.",
    'Also give has_text, page_confidence (0-100) and source_language as a BCP-47 tag such as "ja", "en" or "ko".',
  ].join("\n");

export const CROP_READ_SCHEMA = {
  type: "object",
  properties: {
    has_text: { type: "boolean" },
    page_confidence: { type: "integer" },
    source_language: { type: "string" },
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          index: { type: "integer" },
          is_text: { type: "boolean" },
          kind: { type: "string", enum: [...REGION_KINDS] },
          text: { type: "string" },
          same_balloon_as: { type: "integer" },
          speaker: { type: "string" },
          confidence: { type: "integer" },
        },
        required: ["index", "is_text", "kind", "text", "confidence"],
      },
    },
  },
  required: ["has_text", "page_confidence", "items"],
};

/**
 * Crops only, no page image and no scene: what adult series always send and
 * what any page falls back to after a refusal. `indices` are 1-based block
 * numbers; a split request keeps the page's numbering.
 */
export const buildCropReadRequest = (crops: string[], indices: number[]): ModelRequest => {
  const parts: MessagePart[] = [{ type: "text", text: buildCropInstructions(indices.length) }];
  for (const index of indices) {
    parts.push({ type: "text", text: `Crop ${index}` });
    parts.push({ type: "image", mimeType: "image/jpeg", data: crops[index - 1] });
  }
  return { system: READ_SYSTEM, parts, schema: CROP_READ_SCHEMA, temperature: 0.1, maxOutputTokens: 8192 };
};

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export interface ReadBlocksResult extends ReadResult {
  model: string;
  fallbackUsed: boolean;
  /** The page image was not sent (adult series or after a refusal). */
  cropsOnly: boolean;
}

export const readBlocks = async ({
  ai,
  original,
  width,
  height,
  blocks,
  usage,
  adult = false,
  budget = createCallBudget(),
  crops: givenCrops,
}: {
  ai: AiSettings;
  original: Buffer;
  width: number;
  height: number;
  blocks: TextBlock[];
  usage: UsageBreakdown[];
  /** Adult series: crops only, from the first request. */
  adult?: boolean;
  /** Extra calls for working around refusals; shared with translation. */
  budget?: CallBudget;
  /** Prebuilt crops (tests). */
  crops?: string[];
}): Promise<ReadBlocksResult> => {
  const crops = givenCrops || (await buildBlockCrops(original, width, height, blocks));
  const fallback = canReadImages(ai.readerFallback) ? ai.readerFallback : undefined;
  type RawItem = { index?: unknown };
  const items: RawItem[] = [];
  const origins = new Map<number, "model" | "fallback">();
  const failed = new Map<number, string>();
  const header: { has_text?: unknown; page_confidence?: unknown; source_language?: unknown; scene?: unknown } = {};
  let model = ai.reader.model;
  let fallbackUsed = false;
  let answers = 0;

  const take = (answer: { json: unknown; model: string; fallbackUsed: boolean }, indices: number[]) => {
    const decoded = (answer.json || {}) as typeof header & { items?: RawItem[] };
    const wanted = new Set(indices);
    // Only answers for the crops that were sent; a split request must not
    // overwrite a neighbour read by another request.
    for (const item of Array.isArray(decoded.items) ? decoded.items : []) {
      if (wanted.has(Number(item?.index))) items.push(item);
    }
    for (const index of indices) {
      origins.set(index, answer.fallbackUsed ? "fallback" : "model");
      failed.delete(index);
    }
    header.has_text ||= decoded.has_text;
    header.page_confidence ??= decoded.page_confidence;
    header.source_language ||= decoded.source_language;
    header.scene ||= decoded.scene;
    if (answers === 0) model = answer.model;
    fallbackUsed ||= answer.fallbackUsed;
    answers += 1;
  };
  const markFailed = (indices: number[], error: unknown) => {
    for (const index of indices) failed.set(index, errorText(error).slice(0, 200));
  };

  let stopError: unknown = null;
  const readGroup = async (indices: number[], alreadyFailed: boolean): Promise<void> => {
    if (indices.length === 0 || stopError) return;
    if (!alreadyFailed) {
      try {
        const answer = await callModel({
          ai,
          choice: ai.reader,
          fallback,
          stage: "reading",
          request: buildCropReadRequest(crops, indices),
          usage,
          budget,
        });
        take(answer, indices);
        return;
      } catch (error) {
        if (!isDegradable(error)) {
          stopError = error;
          if (!(error as ModelCallError).capped) markFailed(indices, error);
          else for (const index of indices) if (!failed.has(index)) failed.set(index, "no extra calls left for this page");
          return;
        }
        markFailed(indices, error);
      }
    }
    if (indices.length === 1) return;
    const middle = Math.ceil(indices.length / 2);
    await readGroup(indices.slice(0, middle), false);
    await readGroup(indices.slice(middle), false);
  };

  const all = blocks.map((_, position) => position + 1);
  const cropsOnly = adult;
  let usedCropsOnly = cropsOnly;
  try {
    // The first request is today's call (no budget); refusals of it are
    // worked around with budgeted extra calls.
    const request = cropsOnly
      ? buildCropReadRequest(crops, all)
      : await buildReadRequest(original, width, height, blocks, crops);
    take(await callModel({ ai, choice: ai.reader, fallback, stage: "reading", request, usage }), all);
  } catch (error) {
    if (!isDegradable(error)) throw error;
    markFailed(all, error);
    usedCropsOnly = true;
    // Not adult: the page image goes, the crops are tried once together.
    // Adult (already crops only): straight to halves.
    await readGroup(all, cropsOnly);
  }
  // Nothing read and the last word was quota or an outage: fail as before,
  // so the job can retry later instead of completing an empty page.
  if (answers === 0 && stopError && !(stopError as ModelCallError).capped) throw stopError;

  if (usedCropsOnly) items.sort((a, b) => Number(a.index) - Number(b.index));
  const parsed = parseReadAnswer({ ...header, scene: cropsOnly ? undefined : header.scene, items }, blocks, { origins, failed });
  return { ...parsed, model, fallbackUsed, cropsOnly: usedCropsOnly };
};
