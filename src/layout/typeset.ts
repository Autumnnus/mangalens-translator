import { Box, Point, RegionStyle } from "./types";

/**
 * Text fitting engine shared by the server renderer and the browser preview.
 * It is deliberately independent of any font library: callers supply a
 * `FontMetrics` implementation so both sides measure with the same font file.
 */

export interface FontMetrics {
  /** Advance width in pixels for `text` at `fontSize`, including letter spacing. */
  measure(text: string, fontSize: number, letterSpacing: number): number;
  /** Ascender as a fraction of the font size (positive). */
  ascent: number;
  /** Descender as a fraction of the font size (positive). */
  descent: number;
}

/** Horizontal span available at a given y, or null when y is outside. */
export type Chord = { left: number; right: number };

export interface Shape {
  bounds: Box;
  chordAt(y: number): Chord | null;
}

export const rectShape = (box: Box): Shape => ({
  bounds: box,
  chordAt: (y) =>
    y < box.y || y > box.y + box.h
      ? null
      : { left: box.x, right: box.x + box.w },
});

/** Rectangle with rounded corners; `radius` is a fraction of the shorter side. */
export const roundedRectShape = (box: Box, radius: number): Shape => {
  const r = Math.min(box.w, box.h) * Math.min(0.5, Math.max(0, radius));
  return {
    bounds: box,
    chordAt: (y) => {
      if (y < box.y || y > box.y + box.h) return null;
      const d = Math.min(y - box.y, box.y + box.h - y);
      const inset = d < r ? r - Math.sqrt(Math.max(0, r * r - (r - d) ** 2)) : 0;
      const left = box.x + inset;
      const right = box.x + box.w - inset;
      return right > left ? { left, right } : null;
    },
  };
};

export const ellipseShape = (box: Box): Shape => {
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  const rx = box.w / 2;
  const ry = box.h / 2;
  return {
    bounds: box,
    chordAt: (y) => {
      if (ry <= 0 || rx <= 0) return null;
      const t = (y - cy) / ry;
      if (t < -1 || t > 1) return null;
      const dx = rx * Math.sqrt(Math.max(0, 1 - t * t));
      return { left: cx - dx, right: cx + dx };
    },
  };
};

const polygonBoundsOf = (points: Point[]): Box => {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of points) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
};

/** Every inside span of a polygon on the scanline `y`, left to right. */
export const polygonSpans = (points: Point[], y: number): Chord[] => {
  const xs: number[] = [];
  for (let i = 0; i < points.length; i += 1) {
    const [x1, y1] = points[i];
    const [x2, y2] = points[(i + 1) % points.length];
    if (y1 === y2) continue;
    const inRange = y1 < y2 ? y >= y1 && y < y2 : y >= y2 && y < y1;
    if (!inRange) continue;
    xs.push(x1 + ((y - y1) * (x2 - x1)) / (y2 - y1));
  }
  xs.sort((a, b) => a - b);
  const spans: Chord[] = [];
  for (let i = 0; i + 1 < xs.length; i += 2) spans.push({ left: xs[i], right: xs[i + 1] });
  return spans;
};

/**
 * Scanline intersection. For concave outlines (a bubble with a tail) the span
 * that contains `focusX` (default: the horizontal centre) wins, falling back
 * to the widest one.
 */
export const polygonShape = (points: Point[], focusX?: number): Shape => {
  const bounds = polygonBoundsOf(points);
  const cx = focusX ?? bounds.x + bounds.w / 2;
  return {
    bounds,
    chordAt: (y) => {
      let best: Chord | null = null;
      for (const span of polygonSpans(points, y)) {
        if (span.left <= cx && cx <= span.right) return span;
        if (!best || span.right - span.left > best.right - best.left) {
          best = span;
        }
      }
      return best;
    },
  };
};

/** Shrinks any shape by a horizontal and vertical inset. */
export const insetShape = (shape: Shape, dx: number, dy: number): Shape => {
  const b = shape.bounds;
  const bounds = {
    x: b.x + dx,
    y: b.y + dy,
    w: Math.max(0, b.w - dx * 2),
    h: Math.max(0, b.h - dy * 2),
  };
  return {
    bounds,
    chordAt: (y) => {
      if (y < bounds.y || y > bounds.y + bounds.h) return null;
      const chord = shape.chordAt(y);
      if (!chord) return null;
      const left = chord.left + dx;
      const right = chord.right - dx;
      return right > left ? { left, right } : null;
    },
  };
};

export interface TypesetLine {
  text: string;
  /** Left edge of the line's ink box. */
  x: number;
  baseline: number;
  width: number;
  /** Chord centre at this line, used for centre alignment. */
  centerX: number;
}

export interface TypesetResult {
  fontSize: number;
  lineHeight: number;
  lines: TypesetLine[];
  /** True when the text could not be made to fit even at the floor size. */
  overflow: boolean;
  block: Box;
  /** Letter spacing (em) the lines were set with; tighter than the style when the fit needed it. */
  letterSpacing: number;
  /** Horizontal glyph scale (1 = normal, 0.9 = condensed to 90%). */
  scaleX: number;
}

/** How tightly a run is set: letter spacing (em) and horizontal glyph scale. */
type SetWidth = { letterSpacing: number; scaleX: number };

export interface TypesetOptions {
  text: string;
  shape: Shape;
  style: Pick<
    RegionStyle,
    "fontSize" | "lineHeight" | "align" | "letterSpacing" | "uppercase"
  >;
  metrics: FontMetrics;
  minFontSize: number;
  maxFontSize: number;
  /**
   * Smallest size the fit may drop to, below `minFontSize`, when nothing
   * fits there even with tighter spacing and condensed glyphs. Defaults to
   * `minFontSize`.
   */
  floorFontSize?: number;
  /**
   * Centre of the source lettering. The block is centred on it (clamped to
   * the shape) instead of on the middle of the shape.
   */
  anchor?: Point;
  /** Turkish needs locale-aware casing ("i" -> "İ"). */
  locale?: string;
  /** Lines the source lettering used; a translation stacked far taller gets compacted. */
  sourceLines?: number;
}

const LOCALE_BY_LANGUAGE: Record<string, string> = {
  turkish: "tr",
  türkçe: "tr",
  english: "en",
  german: "de",
  french: "fr",
  spanish: "es",
  italian: "it",
  portuguese: "pt",
  "brazilian portuguese": "pt",
  russian: "ru",
  polish: "pl",
  dutch: "nl",
  azerbaijani: "az",
  indonesian: "id",
  vietnamese: "vi",
};

/**
 * BCP-47 tag for a target language name ("Turkish" -> "tr"). Casing and
 * hyphenation depend on it; Turkish is the default because it is the
 * application's default target.
 */
export const localeForLanguage = (language?: string | null) => {
  const key = language?.trim().toLowerCase();
  if (!key) return "tr";
  if (LOCALE_BY_LANGUAGE[key]) return LOCALE_BY_LANGUAGE[key];
  return /^[a-z]{2,3}(-[a-z0-9]+)*$/.test(key) ? key : "und";
};

const WHITESPACE = /\s+/;

const tokenize = (text: string): string[][] =>
  text
    .replace(/\r/g, "")
    .split("\n")
    .map((paragraph) => paragraph.split(WHITESPACE).filter(Boolean));

/** Shorter words are never hyphenated: "TEŞ-EKKÜR" reads worse than smaller text. */
const MIN_SPLIT_LETTERS = 10;

const TURKISH_VOWELS = new Set(Array.from("aeıioöuüâîûAEIİOÖUÜÂÎÛ"));
const isLetter = (character: string) => /\p{L}/u.test(character);
const letterCount = (characters: string[]) => characters.filter(isLetter).length;

/**
 * Positions a hyphen may go before. Turkish syllables start with at most one
 * consonant ("ya-pıl-ma-mış", "Türk-çe"), which makes the rule exact for
 * native words. Other languages fall back to any position. Either way both
 * sides keep at least two letters, so "ER-EN" style splits cannot happen.
 */
export const hyphenationPoints = (word: string, locale = "tr"): number[] => {
  const characters = Array.from(word);
  let candidates: number[];
  if (locale.toLowerCase().startsWith("tr")) {
    const vowels = characters
      .map((character, index) => (TURKISH_VOWELS.has(character) ? index : -1))
      .filter((index) => index >= 0);
    candidates = [];
    for (let k = 0; k + 1 < vowels.length; k += 1) {
      const between = characters.slice(vowels[k] + 1, vowels[k + 1]);
      if (!between.every(isLetter)) continue;
      candidates.push(between.length === 0 ? vowels[k + 1] : vowels[k + 1] - 1);
    }
  } else {
    candidates = characters.map((_, index) => index).slice(1);
  }
  return candidates.filter(
    (index) =>
      isLetter(characters[index - 1]) &&
      isLetter(characters[index]) &&
      letterCount(characters.slice(0, index)) >= 2 &&
      letterCount(characters.slice(index)) >= 2,
  );
};

/** Splits a word that cannot fit on any line into hyphenated chunks. */
const splitWord = (
  word: string,
  maxWidth: number,
  measure: (text: string) => number,
  locale?: string,
): string[] => {
  if (measure(word) <= maxWidth) return [word];
  const characters = Array.from(word);
  const points = hyphenationPoints(word, locale);
  if (points.length === 0) return [word];
  const chunks: string[] = [];
  let start = 0;
  for (;;) {
    const rest = characters.slice(start).join("");
    const next = points.filter((index) => index > start);
    if (measure(rest) <= maxWidth || next.length === 0) {
      chunks.push(rest);
      return chunks;
    }
    // Longest piece that still fits; the first break point if none does.
    let chosen = next[0];
    for (const index of next) {
      if (measure(characters.slice(start, index).join("") + "-") <= maxWidth) chosen = index;
      else break;
    }
    chunks.push(characters.slice(start, chosen).join("") + "-");
    start = chosen;
  }
};

type LinePlan = { widths: number[]; tops: number[]; centers: number[] };

const planLines = (
  shape: Shape,
  count: number,
  lineHeight: number,
  glyphHeight: number,
  anchorY?: number,
): LinePlan | null => {
  const b = shape.bounds;
  const total = count * lineHeight;
  if (total > b.h + 0.01) return null;
  // Centred on the source lettering when known, kept inside the shape. The
  // chords below are then measured at the rows the lines really occupy.
  const top =
    anchorY === undefined
      ? b.y + (b.h - total) / 2
      : Math.min(Math.max(anchorY - total / 2, b.y), b.y + b.h - total);
  const widths: number[] = [];
  const tops: number[] = [];
  const centers: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const lineTop = top + i * lineHeight;
    // Sample the ink band of the line, not the whole leading box.
    const inkTop = lineTop + (lineHeight - glyphHeight) / 2;
    const inkBottom = inkTop + glyphHeight;
    const samples = [inkTop, (inkTop + inkBottom) / 2, inkBottom];
    let left = -Infinity;
    let right = Infinity;
    for (const y of samples) {
      const chord = shape.chordAt(Math.min(Math.max(y, b.y), b.y + b.h));
      if (!chord) return null;
      left = Math.max(left, chord.left);
      right = Math.min(right, chord.right);
    }
    if (right - left <= 0) return null;
    widths.push(right - left);
    tops.push(lineTop);
    centers.push((left + right) / 2);
  }
  return { widths, tops, centers };
};

/**
 * Splits `words` into exactly `widths.length` lines, minimising raggedness.
 * Returns null when no split respects every width.
 */
const breakIntoLines = (
  words: string[],
  wordWidths: number[],
  spaceWidth: number,
  widths: number[],
): { lines: string[]; cost: number } | null => {
  const n = words.length;
  const k = widths.length;
  if (n === 0 || k === 0 || k > n) return null;
  const INF = Number.POSITIVE_INFINITY;
  // best[j][i]: min cost placing first i words into j lines.
  const best: number[][] = Array.from({ length: k + 1 }, () =>
    new Array<number>(n + 1).fill(INF),
  );
  const prev: number[][] = Array.from({ length: k + 1 }, () =>
    new Array<number>(n + 1).fill(-1),
  );
  best[0][0] = 0;
  for (let j = 1; j <= k; j += 1) {
    const width = widths[j - 1];
    for (let i = j; i <= n; i += 1) {
      let lineWidth = 0;
      for (let start = i - 1; start >= j - 1; start -= 1) {
        lineWidth += wordWidths[start] + (start < i - 1 ? spaceWidth : 0);
        if (lineWidth > width) break;
        if (best[j - 1][start] === INF) continue;
        const slack = (width - lineWidth) / width;
        // The last line may be short; middle lines should be even.
        const weight = j === k ? 0.35 : 1;
        const cost = best[j - 1][start] + slack * slack * weight;
        if (cost < best[j][i]) {
          best[j][i] = cost;
          prev[j][i] = start;
        }
      }
    }
  }
  if (best[k][n] === INF) return null;
  const lines: string[] = [];
  let end = n;
  for (let j = k; j >= 1; j -= 1) {
    const start = prev[j][end];
    lines.unshift(words.slice(start, end).join(" "));
    end = start;
  }
  return { lines, cost: best[k][n] };
};

const layoutAtSize = (
  paragraphs: string[][],
  fontSize: number,
  options: TypesetOptions,
  set: SetWidth,
  allowOverflow: boolean,
  allowSplit = allowOverflow,
): TypesetResult | null => {
  const { shape, metrics, style } = options;
  const lineHeight = fontSize * style.lineHeight;
  const glyphHeight = fontSize * (metrics.ascent + metrics.descent);
  const measure = (text: string) =>
    metrics.measure(text, fontSize, set.letterSpacing) * set.scaleX;
  const spaceWidth = measure("a a") - measure("aa");
  const maxLines = Math.max(1, Math.floor((shape.bounds.h + 0.01) / lineHeight));
  const widestChord = (() => {
    let widest = 0;
    const steps = 12;
    for (let i = 0; i <= steps; i += 1) {
      const y = shape.bounds.y + (shape.bounds.h * i) / steps;
      const chord = shape.chordAt(y);
      if (chord) widest = Math.max(widest, chord.right - chord.left);
    }
    return widest;
  })();
  if (widestChord <= 0) return null;

  // Hyphenating a word is a last resort: while searching for the largest
  // font size, a word that cannot fit on the widest line makes this size
  // infeasible, so a smaller size without a split wins.
  const needsSplit = paragraphs.some((paragraph) =>
    paragraph.some((word) => measure(word) > widestChord),
  );
  // At the overflow fallback a word that may not be split simply overflows.
  if (needsSplit && !allowSplit && !allowOverflow) return null;
  const pieces = paragraphs.map((paragraph) =>
    paragraph.map((word) =>
      allowSplit && letterCount(Array.from(word)) >= MIN_SPLIT_LETTERS
        ? splitWord(word, widestChord, measure, options.locale)
        : [word],
    ),
  );
  // One hyphen per word at most while a size is still being searched: a
  // word chopped into three lines reads worse than slightly smaller text.
  if (!allowOverflow && pieces.some((paragraph) => paragraph.some((parts) => parts.length > 2))) {
    return null;
  }
  const words = pieces.map((paragraph) => paragraph.flat());
  const forcedBreaks = words.length - 1;
  const totalWords = words.reduce((sum, list) => sum + list.length, 0);
  if (totalWords === 0) return null;

  let bestPlan: {
    plan: LinePlan;
    lines: string[];
    cost: number;
  } | null = null;

  for (let count = Math.max(1, words.length); count <= maxLines; count += 1) {
    const plan = planLines(shape, count, lineHeight, glyphHeight, options.anchor?.[1]);
    if (!plan) break;
    // Distribute line budget across forced paragraphs.
    const distribute = (remaining: number, index: number): string[] | null => {
      if (index === words.length) return remaining === 0 ? [] : null;
      const paragraph = words[index];
      const wordWidths = paragraph.map(measure);
      const minLines = 1;
      const maxLinesHere = remaining - (words.length - index - 1);
      let best: { lines: string[]; cost: number } | null = null;
      for (let take = minLines; take <= maxLinesHere; take += 1) {
        const offset = count - remaining;
        const widths = plan.widths.slice(offset, offset + take);
        const broken = breakIntoLines(
          paragraph,
          wordWidths,
          spaceWidth,
          widths,
        );
        if (!broken) continue;
        const rest = distribute(remaining - take, index + 1);
        if (!rest) continue;
        const cost = broken.cost + rest.length * 0.02;
        if (!best || cost < best.cost) {
          best = { lines: [...broken.lines, ...rest], cost };
        }
      }
      return best?.lines ?? null;
    };
    const lines = distribute(count, 0);
    if (!lines) continue;
    const cost =
      lines.reduce((sum, line, index) => {
        const slack = (plan.widths[index] - measure(line)) / plan.widths[index];
        return sum + slack * slack;
      }, 0) +
      count * 0.05;
    if (!bestPlan || cost < bestPlan.cost) bestPlan = { plan, lines, cost };
  }

  if (!bestPlan) {
    if (!allowOverflow) return null;
    // Greedy wrap at the widest chord; lines may spill past the area.
    const lines: string[] = [];
    for (const paragraph of words) {
      let line = "";
      for (const word of paragraph) {
        const candidate = line ? `${line} ${word}` : word;
        if (!line || measure(candidate) <= widestChord) {
          line = candidate;
        } else {
          lines.push(line);
          line = word;
        }
      }
      if (line) lines.push(line);
    }
    const b = shape.bounds;
    const top = b.y + (b.h - lines.length * lineHeight) / 2;
    const cx = b.x + b.w / 2;
    return finish(
      lines,
      {
        widths: lines.map(() => widestChord),
        tops: lines.map((_, index) => top + index * lineHeight),
        centers: lines.map(() => cx),
      },
      fontSize,
      lineHeight,
      options,
      measure,
      set,
      true,
    );
  }
  void forcedBreaks;
  return finish(
    bestPlan.lines,
    bestPlan.plan,
    fontSize,
    lineHeight,
    options,
    measure,
    set,
    false,
  );
};

const finish = (
  lines: string[],
  plan: LinePlan,
  fontSize: number,
  lineHeight: number,
  options: TypesetOptions,
  measure: (text: string) => number,
  set: SetWidth,
  overflow: boolean,
): TypesetResult => {
  const { metrics, style } = options;
  const glyphHeight = fontSize * (metrics.ascent + metrics.descent);
  const anchorX = options.anchor?.[0];
  const placed: TypesetLine[] = lines.map((text, index) => {
    const width = measure(text);
    const centerX = plan.centers[index];
    const available = plan.widths[index];
    const chordLeft = centerX - available / 2;
    // Centred lines sit on the source lettering's centre as far as their
    // chord allows; a line as wide as its chord ends up centred on it.
    const centred =
      anchorX === undefined || width >= available
        ? centerX - width / 2
        : Math.min(Math.max(anchorX - width / 2, chordLeft), chordLeft + available - width);
    const x =
      style.align === "left"
        ? chordLeft
        : style.align === "right"
          ? centerX + available / 2 - width
          : centred;
    const baseline =
      plan.tops[index] +
      (lineHeight - glyphHeight) / 2 +
      metrics.ascent * fontSize;
    return { text, x, baseline, width, centerX };
  });
  const left = Math.min(...placed.map((line) => line.x));
  const right = Math.max(...placed.map((line) => line.x + line.width));
  return {
    fontSize,
    lineHeight,
    lines: placed,
    overflow,
    block: {
      x: left,
      y: plan.tops[0] ?? options.shape.bounds.y,
      w: Math.max(0, right - left),
      h: lines.length * lineHeight,
    },
    letterSpacing: set.letterSpacing,
    scaleX: set.scaleX,
  };
};

/**
 * Fit ladder, least visible change first. Each step only wins over the
 * previous choice when it buys clearly larger text (`gain`, relative to the
 * normal setting) or when the previous one does not fit at all:
 * tighter letter spacing, then glyphs condensed to 95% and 90%.
 */
const SET_WIDTH_STEPS = [
  { tracking: 0, scaleX: 1, gain: 1 },
  { tracking: -0.025, scaleX: 1, gain: 1.03 },
  { tracking: -0.025, scaleX: 0.95, gain: 1.1 },
  { tracking: -0.025, scaleX: 0.9, gain: 1.18 },
] as const;

export const typesetText = (options: TypesetOptions): TypesetResult | null => {
  const { style } = options;
  const source = style.uppercase
    ? options.text.toLocaleUpperCase(options.locale || "tr")
    : options.text;
  const paragraphs = tokenize(source);
  if (paragraphs.every((paragraph) => paragraph.length === 0)) return null;

  const normal: SetWidth = { letterSpacing: style.letterSpacing, scaleX: 1 };
  if (style.fontSize !== "auto") {
    return layoutAtSize(paragraphs, style.fontSize, options, normal, true);
  }

  const min = Math.min(options.minFontSize, options.maxFontSize);
  const max = Math.max(options.minFontSize, options.maxFontSize);
  const floor = Math.min(min, options.floorFontSize ?? min);
  const steps = SET_WIDTH_STEPS.map((step) => ({
    gain: step.gain,
    set: {
      letterSpacing: Math.max(-0.2, style.letterSpacing + step.tracking),
      scaleX: step.scaleX,
    },
  }));
  const tightest = steps[steps.length - 1].set;

  // Largest size in [low, high] at which the text fits.
  const search = (allowSplit: boolean, set: SetWidth, low: number, high: number): TypesetResult | null => {
    const atHigh = layoutAtSize(paragraphs, high, options, set, false, allowSplit);
    if (atHigh) return atHigh;
    let best: TypesetResult | null = null;
    for (let iteration = 0; iteration < 14; iteration += 1) {
      const mid = (low + high) / 2;
      const attempt = layoutAtSize(paragraphs, mid, options, set, false, allowSplit);
      if (attempt) {
        best = attempt;
        low = mid;
      } else {
        high = mid;
      }
      if (high - low < 0.15) break;
    }
    return best;
  };

  // Walks the ladder over one size range; see SET_WIDTH_STEPS. Below the
  // minimum size every step is a compromise and setting tighter comes
  // before shrinking further, so there the largest result wins outright.
  const ladder = (allowSplit: boolean, low: number, high: number, belowMin = false): TypesetResult | null => {
    let chosen: { result: TypesetResult; gain: number } | null = null;
    for (const step of steps) {
      if (chosen && chosen.result.fontSize >= high - 0.15) break;
      const result = search(allowSplit, step.set, low, high);
      if (!result) continue;
      const required = belowMin ? 1.01 : step.gain / (chosen?.gain ?? 1);
      if (!chosen || result.fontSize >= chosen.result.fontSize * required) {
        chosen = { result, gain: step.gain };
      }
    }
    return chosen?.result ?? null;
  };

  const longestWord = paragraphs.reduce(
    (max, paragraph) =>
      paragraph.reduce((inner, word) => Math.max(inner, letterCount(Array.from(word))), max),
    0,
  );
  const splittable = longestWord >= MIN_SPLIT_LETTERS;

  // Hyphenation is ugly, so it only wins when it buys clearly larger text
  // (a single very long word in a narrow balloon).
  const unsplit = ladder(false, min, max);
  const split = splittable ? search(true, normal, min, max) : null;
  if (split && (!unsplit || split.fontSize > unsplit.fontSize * 1.35)) {
    return split;
  }
  if (unsplit) return compact(unsplit, paragraphs, options, min);

  // Nothing fits at the minimum size even set tighter: smaller text down to
  // the floor, then hyphenation. The text never gets a backing painted
  // behind it, so the last resort is the floor size with `overflow` set.
  if (floor < min) {
    const smaller = ladder(false, floor, min, true);
    if (smaller) return smaller;
  }
  if (splittable) {
    const hyphenated = ladder(true, floor, max, true);
    if (hyphenated) return hyphenated;
  }
  return layoutAtSize(paragraphs, floor, options, tightest, true, splittable);
};

const singleWordShare = (result: TypesetResult) =>
  result.lines.filter((line) => !line.text.includes(" ")).length / Math.max(1, result.lines.length);

/**
 * The largest size is not always the best: in a narrow box it can leave one
 * word per line ("BU / HİS / DE / NE"), a tall column that reads badly and
 * looks nothing like the original lettering. When the translation needs more
 * lines than the source had and most of them hold a single word, the largest
 * size down to 72% that saves at least two lines wins.
 */
const compact = (
  largest: TypesetResult,
  paragraphs: string[][],
  options: TypesetOptions,
  min: number,
): TypesetResult => {
  const lines = largest.lines.length;
  const taller = options.sourceLines === undefined || lines > options.sourceLines + 1;
  if (lines < 4 || !taller || singleWordShare(largest) < 0.5) return largest;
  const floor = Math.max(min, largest.fontSize * 0.72);
  for (let size = largest.fontSize * 0.95; size >= floor; size *= 0.95) {
    const attempt = layoutAtSize(paragraphs, size, options, largest, false, false);
    if (attempt && attempt.lines.length <= lines - 2) return attempt;
  }
  return largest;
};
