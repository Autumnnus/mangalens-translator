import { Box, Point } from "@/layout/types";

/**
 * Pixel-level bubble analysis on a raw RGB(A) buffer. This is the server-side
 * successor of the browser flood fill: it finds the connected, uniformly
 * coloured interior around a detected text box so the source glyphs can be
 * painted out without touching the outline or surrounding artwork.
 */

export interface RawImage {
  data: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
  channels: number;
}

export interface InteriorResult {
  polygon: Point[];
  fillColor: string;
  /** 0-255 luminance of the fill colour. */
  luma: number;
  confidence: number;
  /** Share of the row hull the interior fills. */
  compactness?: number;
}

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));

const luminance = (r: number, g: number, b: number) =>
  r * 0.299 + g * 0.587 + b * 0.114;

const toHex = (r: number, g: number, b: number) =>
  `#${[r, g, b]
    .map((value) => clamp(Math.round(value), 0, 255).toString(16).padStart(2, "0"))
    .join("")}`;

export const hexToRgb = (hex: string): [number, number, number] => {
  const clean = hex.replace("#", "");
  const full =
    clean.length === 3
      ? clean
          .split("")
          .map((c) => c + c)
          .join("")
      : clean.slice(0, 6);
  const value = Number.parseInt(full, 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
};

const median = (values: number[]) => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

/** Median colour of the pixels in `box`, ignoring outliers by channel. */
export const sampleBoxColor = (image: RawImage, box: Box) => {
  const x0 = clamp(Math.floor(box.x), 0, image.width - 1);
  const y0 = clamp(Math.floor(box.y), 0, image.height - 1);
  const x1 = clamp(Math.ceil(box.x + box.w), x0 + 1, image.width);
  const y1 = clamp(Math.ceil(box.y + box.h), y0 + 1, image.height);
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  const stepX = Math.max(1, Math.floor((x1 - x0) / 64));
  const stepY = Math.max(1, Math.floor((y1 - y0) / 64));
  for (let y = y0; y < y1; y += stepY) {
    for (let x = x0; x < x1; x += stepX) {
      const offset = (y * image.width + x) * image.channels;
      rs.push(image.data[offset]);
      gs.push(image.data[offset + 1]);
      bs.push(image.data[offset + 2]);
    }
  }
  const r = median(rs);
  const g = median(gs);
  const b = median(bs);
  return { color: toHex(r, g, b), luma: luminance(r, g, b), rgb: [r, g, b] as const };
};

/**
 * Median colour of the ring just outside `box`. For a text box inside a
 * bubble this is the bubble's background.
 */
export const sampleRingColor = (image: RawImage, box: Box, ratio = 0.18) => {
  const dx = Math.max(3, box.w * ratio);
  const dy = Math.max(3, box.h * ratio);
  const outer = {
    x: clamp(box.x - dx, 0, image.width),
    y: clamp(box.y - dy, 0, image.height),
    w: 0,
    h: 0,
  };
  outer.w = clamp(box.x + box.w + dx, 0, image.width) - outer.x;
  outer.h = clamp(box.y + box.h + dy, 0, image.height) - outer.y;
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  const x0 = Math.floor(outer.x);
  const y0 = Math.floor(outer.y);
  const x1 = Math.ceil(outer.x + outer.w);
  const y1 = Math.ceil(outer.y + outer.h);
  const ix0 = Math.floor(box.x);
  const iy0 = Math.floor(box.y);
  const ix1 = Math.ceil(box.x + box.w);
  const iy1 = Math.ceil(box.y + box.h);
  const step = Math.max(1, Math.floor(Math.max(outer.w, outer.h) / 160));
  for (let y = y0; y < y1; y += step) {
    for (let x = x0; x < x1; x += step) {
      if (x >= ix0 && x < ix1 && y >= iy0 && y < iy1) continue;
      if (x < 0 || y < 0 || x >= image.width || y >= image.height) continue;
      const offset = (y * image.width + x) * image.channels;
      rs.push(image.data[offset]);
      gs.push(image.data[offset + 1]);
      bs.push(image.data[offset + 2]);
    }
  }
  if (rs.length === 0) return { ...sampleBoxColor(image, box), spread: 0, brightFraction: 1 };
  const r = median(rs);
  const g = median(gs);
  const b = median(bs);
  const lumas = rs.map((_, index) => luminance(rs[index], gs[index], bs[index])).sort((a, b2) => a - b2);
  const spread =
    lumas[Math.floor(lumas.length * 0.9)] - lumas[Math.floor(lumas.length * 0.1)];
  const brightFraction = lumas.filter((value) => value >= 200).length / lumas.length;
  return {
    color: toHex(r, g, b),
    luma: luminance(r, g, b),
    rgb: [r, g, b] as const,
    /** Luminance spread (p90 - p10) of the ring; small on paper, large on artwork. */
    spread,
    /** Share of near-white pixels; paper stays high even when an outline crosses the ring. */
    brightFraction,
  };
};

/** Ramer–Douglas–Peucker simplification. */
const simplifyPolyline = (points: Point[], epsilon: number): Point[] => {
  if (points.length < 3) return points;
  const [sx, sy] = points[0];
  const [ex, ey] = points[points.length - 1];
  let maxDistance = 0;
  let index = 0;
  const length = Math.hypot(ex - sx, ey - sy) || 1;
  for (let i = 1; i < points.length - 1; i += 1) {
    const [px, py] = points[i];
    const distance =
      Math.abs((ey - sy) * px - (ex - sx) * py + ex * sy - ey * sx) / length;
    if (distance > maxDistance) {
      maxDistance = distance;
      index = i;
    }
  }
  if (maxDistance <= epsilon) return [points[0], points[points.length - 1]];
  const left = simplifyPolyline(points.slice(0, index + 1), epsilon);
  const right = simplifyPolyline(points.slice(index), epsilon);
  return [...left.slice(0, -1), ...right];
};

export interface InteriorOptions {
  /**
   * Search margins around the text box, as fractions of its size. The
   * search widens through this list while the interior still touches the
   * window edge; a real bubble stops touching, a leak never does.
   */
  expandSteps?: number[];
  /** Longest side of the analysis raster. */
  analysisSize?: number;
  /**
   * Erosion radius in analysis pixels. Thin gaps in the outline (dashed
   * thought bubbles, hatching that meets the bubble) are narrower than this,
   * so the flood cannot escape through them.
   */
  erode?: number;
  /** Detector's balloon bounds; the search starts by covering this box. */
  hint?: Box;
  /** Receives one line per rejected attempt; useful in previews and tests. */
  diagnostics?: string[];
}

/**
 * Finds the bubble interior that encloses `textBox`. Returns null when the
 * surrounding area does not look like a closed, uniformly coloured container
 * (screentone, open panels, artwork), in which case the caller should fall
 * back to a geometric mask.
 */
export const detectBubbleInterior = (
  image: RawImage,
  textBox: Box,
  options: InteriorOptions = {},
): InteriorResult | null => {
  const steps = options.expandSteps ?? [0.45, 0.95, 1.7, 3.0];
  let last: InteriorResult | null = null;
  for (const expand of steps) {
    const attempt = detectInteriorOnce(image, textBox, expand, options);
    if (!attempt) return last;
    if (attempt.result) {
      last = attempt.result;
      if (attempt.touchedEdges === 0) return attempt.result;
      options.diagnostics?.push(
        `expand=${expand}: interior touches ${attempt.touchedEdges} window edge(s)`,
      );
    } else if (!attempt.retryLarger) {
      return last;
    }
  }
  // Still touching the window after the widest search: treat as a leak
  // unless only one edge is involved (a bubble cut by the panel border).
  return last && last.confidence >= 0.4 ? last : null;
};

type InteriorAttempt =
  | { result: InteriorResult; touchedEdges: number; retryLarger?: false }
  | { result: null; touchedEdges: number; retryLarger: boolean };

const detectInteriorOnce = (
  image: RawImage,
  textBox: Box,
  expand: number,
  options: InteriorOptions,
): InteriorAttempt | null => {
  const analysisSize = options.analysisSize ?? 320;
  const erode = Math.max(0, Math.round(options.erode ?? 2));
  // The window grows from the text box; a balloon hint widens the start so
  // small labels inside large boxes are not clipped by the first steps.
  const seed = options.hint
    ? {
        x: Math.min(textBox.x, options.hint.x),
        y: Math.min(textBox.y, options.hint.y),
        w:
          Math.max(textBox.x + textBox.w, options.hint.x + options.hint.w) -
          Math.min(textBox.x, options.hint.x),
        h:
          Math.max(textBox.y + textBox.h, options.hint.y + options.hint.h) -
          Math.min(textBox.y, options.hint.y),
      }
    : textBox;
  const expandX = Math.max(14, seed.w * expand);
  const expandY = Math.max(14, seed.h * expand);
  const searchLeft = Math.floor(clamp(seed.x - expandX, 0, image.width));
  const searchTop = Math.floor(clamp(seed.y - expandY, 0, image.height));
  const searchRight = Math.ceil(
    clamp(seed.x + seed.w + expandX, 0, image.width),
  );
  const searchBottom = Math.ceil(
    clamp(seed.y + seed.h + expandY, 0, image.height),
  );
  const searchWidth = searchRight - searchLeft;
  const searchHeight = searchBottom - searchTop;
  const reject = (reason: string, retryLarger = false): InteriorAttempt => {
    options.diagnostics?.push(`expand=${expand}: ${reason}`);
    return { result: null, touchedEdges: 0, retryLarger };
  };
  if (searchWidth < 8 || searchHeight < 8) return reject("window too small");

  const scale = Math.min(1, analysisSize / Math.max(searchWidth, searchHeight));
  const width = Math.max(8, Math.round(searchWidth * scale));
  const height = Math.max(8, Math.round(searchHeight * scale));
  const scaleX = searchWidth / width;
  const scaleY = searchHeight / height;

  // Box-filter downsample into a compact RGB raster.
  const pixels = new Uint8ClampedArray(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    const sy0 = searchTop + Math.floor(y * scaleY);
    const sy1 = Math.min(searchBottom, searchTop + Math.floor((y + 1) * scaleY));
    for (let x = 0; x < width; x += 1) {
      const sx0 = searchLeft + Math.floor(x * scaleX);
      const sx1 = Math.min(searchRight, searchLeft + Math.floor((x + 1) * scaleX));
      let r = 0;
      let g = 0;
      let b = 0;
      let count = 0;
      for (let sy = sy0; sy < Math.max(sy0 + 1, sy1); sy += 1) {
        for (let sx = sx0; sx < Math.max(sx0 + 1, sx1); sx += 1) {
          const offset = (sy * image.width + sx) * image.channels;
          r += image.data[offset];
          g += image.data[offset + 1];
          b += image.data[offset + 2];
          count += 1;
        }
      }
      const target = (y * width + x) * 3;
      pixels[target] = r / count;
      pixels[target + 1] = g / count;
      pixels[target + 2] = b / count;
    }
  }

  const relative = {
    x: (textBox.x - searchLeft) / scaleX,
    y: (textBox.y - searchTop) / scaleY,
    w: textBox.w / scaleX,
    h: textBox.h / scaleY,
  };

  // The background colour is sampled from a thin ring around the text box:
  // inside the bubble but outside the glyphs.
  const ring = sampleRingColor(
    { data: pixels, width, height, channels: 3 },
    relative,
    0.14,
  );
  const [seedR, seedG, seedB] = ring.rgb;
  const seedLuma = ring.luma;
  const dark = seedLuma < 110;
  if (!dark && seedLuma < 120) {
    return reject(`ring luma ${seedLuma.toFixed(0)} is mid-grey (tone?)`);
  }

  const colorDistance = (offset: number) =>
    Math.sqrt(
      (pixels[offset] - seedR) ** 2 +
        (pixels[offset + 1] - seedG) ** 2 +
        (pixels[offset + 2] - seedB) ** 2,
    );
  const isBackground = (index: number) => {
    const offset = index * 3;
    const luma = luminance(pixels[offset], pixels[offset + 1], pixels[offset + 2]);
    // Dark balloons sit next to dark artwork far more often than paper sits
    // next to near-white, so the dark tolerance is much tighter.
    if (dark) return luma <= seedLuma + 28 && colorDistance(offset) <= 48;
    return luma >= Math.max(128, seedLuma - 58) && colorDistance(offset) <= 105;
  };

  const light = new Uint8Array(width * height);
  for (let index = 0; index < light.length; index += 1) {
    light[index] = isBackground(index) ? 1 : 0;
  }
  // Erosion: a pixel survives only if its whole neighbourhood is background.
  const eroded = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x;
      if (!light[index]) continue;
      let keep = 1;
      for (let dy = -erode; dy <= erode && keep; dy += 1) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -erode; dx <= erode; dx += 1) {
          const nx = x + dx;
          if (nx < 0 || nx >= width) continue;
          if (!light[ny * width + nx]) {
            keep = 0;
            break;
          }
        }
      }
      eroded[index] = keep;
    }
  }

  // Candidate seeds: a grid inside the text box (gaps between glyph lines)
  // plus the ring around it. Each candidate's component is scored on how well
  // it encloses the text box, so a box that drifts onto the outline cannot
  // seed the page background by accident.
  const candidates: number[] = [];
  const pushCandidate = (x: number, y: number) => {
    const cx = clamp(Math.round(x), 0, width - 1);
    const cy = clamp(Math.round(y), 0, height - 1);
    const index = cy * width + cx;
    if (eroded[index] && !candidates.includes(index)) candidates.push(index);
  };
  const margin = erode + 2;
  for (let gy = 0; gy <= 4; gy += 1) {
    for (let gx = 0; gx <= 6; gx += 1) {
      pushCandidate(
        relative.x + (relative.w * gx) / 6,
        relative.y + (relative.h * gy) / 4,
      );
    }
  }
  for (let t = 0; t <= 8; t += 1) {
    const fx = relative.x + (relative.w * t) / 8;
    const fy = relative.y + (relative.h * t) / 8;
    pushCandidate(fx, relative.y - margin);
    pushCandidate(fx, relative.y + relative.h + margin);
    pushCandidate(relative.x - margin, fy);
    pushCandidate(relative.x + relative.w + margin, fy);
  }
  if (candidates.length === 0) {
    return reject("no background pixel in or around the text box");
  }

  const labels = new Int32Array(width * height); // 0 = unlabelled
  const queue = new Int32Array(width * height);
  const textArea = Math.max(1, relative.w * relative.h);

  type Evaluation = {
    dilated: Uint8Array;
    dilatedCount: number;
    rows: { y: number; left: number; right: number }[];
    touchedEdges: number;
    compactness: number;
    coverage: number;
    score: number;
    reason?: string;
  };

  const evaluate = (seedIndex: number, label: number): Evaluation | null => {
    let head = 0;
    let tail = 0;
    queue[tail++] = seedIndex;
    labels[seedIndex] = label;
    let pixelCount = 0;
    while (head < tail) {
      const index = queue[head++];
      pixelCount += 1;
      const x = index % width;
      const y = (index - x) / width;
      const neighbours = [
        x > 0 ? index - 1 : -1,
        x < width - 1 ? index + 1 : -1,
        y > 0 ? index - width : -1,
        y < height - 1 ? index + width : -1,
      ];
      for (const next of neighbours) {
        if (next >= 0 && eroded[next] && labels[next] === 0) {
          labels[next] = label;
          queue[tail++] = next;
        }
      }
    }
    if (pixelCount < textArea * 0.25) return null;

    // Dilate back within the background mask so the hull reaches the outline.
    const dilated = new Uint8Array(width * height);
    let edgeFlags = 0;
    let dilatedCount = 0;
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const index = y * width + x;
        if (!light[index]) continue;
        let near = labels[index] === label ? 1 : 0;
        for (let dy = -erode; dy <= erode && !near; dy += 1) {
          const ny = y + dy;
          if (ny < 0 || ny >= height) continue;
          for (let dx = -erode; dx <= erode; dx += 1) {
            const nx = x + dx;
            if (nx < 0 || nx >= width) continue;
            if (labels[ny * width + nx] === label) {
              near = 1;
              break;
            }
          }
        }
        if (!near) continue;
        dilated[index] = 1;
        dilatedCount += 1;
        if (x === 0) edgeFlags |= 1;
        if (x === width - 1) edgeFlags |= 2;
        if (y === 0) edgeFlags |= 4;
        if (y === height - 1) edgeFlags |= 8;
      }
    }
    const touchedEdges = [1, 2, 4, 8].filter((flag) => edgeFlags & flag).length;

    const rows: { y: number; left: number; right: number }[] = [];
    let hullArea = 0;
    for (let y = 0; y < height; y += 1) {
      let left = width;
      let right = -1;
      const rowOffset = y * width;
      for (let x = 0; x < width; x += 1) {
        if (dilated[rowOffset + x]) {
          if (x < left) left = x;
          if (x > right) right = x;
        }
      }
      if (right >= left) {
        rows.push({ y, left, right });
        hullArea += right - left + 1;
      }
    }
    const compactness = dilatedCount / Math.max(1, hullArea);
    const coverRows = rows.filter(
      (row) => row.y >= relative.y && row.y <= relative.y + relative.h,
    );
    const covered = coverRows.filter(
      (row) =>
        row.left <= relative.x + relative.w * 0.08 &&
        row.right >= relative.x + relative.w * 0.92,
    ).length;
    const coverage = coverRows.length ? covered / coverRows.length : 0;

    let reason: string | undefined;
    if (dilatedCount / (width * height) > 0.9) reason = "fills the whole window";
    else if (touchedEdges >= 3) reason = `touches ${touchedEdges} window edges`;
    else if (rows.length < 3) reason = "degenerate";
    else if (compactness < 0.6) reason = `not compact (${compactness.toFixed(2)})`;
    else if (coverage < 0.7) reason = `covers only ${(coverage * 100).toFixed(0)}% of the text box rows`;
    else if (options.hint) {
      const interiorArea = dilatedCount * scaleX * scaleY;
      const hintArea = Math.max(1, options.hint.w * options.hint.h);
      if (interiorArea > hintArea * 2.6) {
        reason = `far larger than the balloon hint (${Math.round(interiorArea)}px vs ${Math.round(hintArea)}px)`;
      }
    }
    const score = coverage * 2 + compactness - touchedEdges * 0.4;
    return { dilated, dilatedCount, rows, touchedEdges, compactness, coverage, score, reason };
  };

  let best: Evaluation | null = null;
  let bestRejected: Evaluation | null = null;
  let label = 0;
  for (const seedIndex of candidates) {
    if (labels[seedIndex] !== 0) continue;
    label += 1;
    const evaluation = evaluate(seedIndex, label);
    if (!evaluation) continue;
    if (evaluation.reason) {
      if (!bestRejected || evaluation.score > bestRejected.score) bestRejected = evaluation;
      continue;
    }
    if (!best || evaluation.score > best.score) best = evaluation;
  }
  if (!best) {
    // Touching the window or filling it means the balloon is larger than
    // the search area: the caller should widen it before giving up.
    const reason = bestRejected?.reason || "no enclosing interior found";
    return reject(reason, /touches|fills/.test(reason));
  }
  const { dilated, dilatedCount, rows, touchedEdges, compactness, coverage } = best;

  // Fill colour from the interior itself.
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  const sampleStep = Math.max(1, Math.floor(dilatedCount / 4000));
  let seen = 0;
  for (let index = 0; index < dilated.length; index += 1) {
    if (!dilated[index]) continue;
    seen += 1;
    if (seen % sampleStep) continue;
    rs.push(pixels[index * 3]);
    gs.push(pixels[index * 3 + 1]);
    bs.push(pixels[index * 3 + 2]);
  }
  const fr = median(rs);
  const fg = median(gs);
  const fb = median(bs);

  // Trace the hull as a polygon and simplify it in analysis space.
  const leftEdge: Point[] = rows.map((row) => [row.left, row.y]);
  const rightEdge: Point[] = rows.map((row) => [row.right + 1, row.y + 1]);
  const epsilon = 0.9;
  const leftSimplified = simplifyPolyline(leftEdge, epsilon);
  const rightSimplified = simplifyPolyline(rightEdge.reverse(), epsilon);
  const toImage = ([x, y]: Point): Point => [
    Math.round((searchLeft + x * scaleX) * 10) / 10,
    Math.round((searchTop + y * scaleY) * 10) / 10,
  ];
  const polygon = [...leftSimplified, ...rightSimplified].map(toImage);

  const confidence = clamp(
    0.5 +
      Math.min(0.3, dilatedCount / textArea / 10) -
      touchedEdges * 0.12 +
      (coverage - 0.7) * 0.5 +
      (compactness - 0.72) * 0.3,
    0,
    1,
  );

  return {
    result: {
      polygon,
      fillColor: toHex(fr, fg, fb),
      luma: luminance(fr, fg, fb),
      confidence,
    },
    touchedEdges,
  };
};

// ---------------------------------------------------------------------------
// Flood-fill interior

export interface FloodInteriorOptions {
  /** Search margins around the text box, as fractions of its size. */
  expandSteps?: number[];
  /** Longest side of the analysis raster. */
  analysisSize?: number;
  /** Largest RGB distance from the seed colour that still counts as interior. */
  colorTolerance?: number;
  /** Smallest share of the row hull the interior may fill (balloons are compact). */
  minCompactness?: number;
  diagnostics?: string[];
}

type FloodAttempt =
  | { kind: "found"; result: InteriorResult; touchedEdges: number }
  | { kind: "leak" }
  | { kind: "none" };

/**
 * Permissive interior search, the approach of the pre-v2 browser renderer:
 * flood from light pixels in and around the text box through similar light
 * pixels, with no erosion. Glyph gaps do not block it, so it finds the whole
 * balloon where `detectBubbleInterior` often stops at the text block. It is
 * weak on dashed or hatched outlines, which it reports as leaks; the caller
 * then falls back to the stricter search.
 */
export const findInteriorByFlood = (
  image: RawImage,
  textBox: Box,
  options: FloodInteriorOptions = {},
): InteriorResult | null => {
  const steps = options.expandSteps ?? [0.38, 0.8, 1.5, 2.4, 4, 6];
  // Everything is compared with the paper between the glyphs, not with the
  // seed pixel: a seed can land on an anti-aliased edge or, past the balloon
  // outline, on the artwork.
  // Small lettering is mostly ink and anti-aliasing: sample a margin
  // around it too.
  const margin = Math.min(textBox.w, textBox.h) * 0.25;
  const paper = sampleTextBackground(image, {
    x: textBox.x - margin,
    y: textBox.y - margin,
    w: textBox.w + margin * 2,
    h: textBox.h + margin * 2,
  });
  if (paper.luma < 150) {
    options.diagnostics?.push("flood: text sits on a dark or mid-tone surface");
    return null;
  }
  // Touching one side of the window can mean the balloon continues past it,
  // or that it is cut by a panel or page border. Widen until it stops
  // touching; keep the one-sided result in case the wider windows leak.
  let oneSided: InteriorResult | null = null;
  let touchedTwo = false;
  for (const expand of steps) {
    const attempt = floodOnce(image, textBox, expand, paper.rgb, options);
    if (attempt.kind === "none") return oneSided;
    if (attempt.kind === "leak") continue;
    if (attempt.touchedEdges === 0) return attempt.result;
    if (attempt.touchedEdges === 1) oneSided = attempt.result;
    else touchedTwo = true;
  }
  if (oneSided) return oneSided;
  options.diagnostics?.push(
    touchedTwo
      ? "flood: interior keeps touching the search window (spreading into artwork)"
      : "flood: every component leaks",
  );
  return null;
};

const floodOnce = (
  image: RawImage,
  textBox: Box,
  expand: number,
  paper: readonly [number, number, number],
  options: FloodInteriorOptions,
): FloodAttempt => {
  const note = (message: string) => options.diagnostics?.push(`flood expand=${expand}: ${message}`);
  // A wide, short text block sits in a balloon that is much taller than the
  // text; grow the window at least half as fast vertically as horizontally.
  const expandX = Math.max(12, textBox.w * expand);
  const expandY = Math.max(12, textBox.h * expand, expandX * 0.5);
  const searchLeft = Math.floor(clamp(textBox.x - expandX, 0, image.width));
  const searchTop = Math.floor(clamp(textBox.y - expandY, 0, image.height));
  const searchRight = Math.ceil(clamp(textBox.x + textBox.w + expandX, 0, image.width));
  const searchBottom = Math.ceil(clamp(textBox.y + textBox.h + expandY, 0, image.height));
  const searchWidth = searchRight - searchLeft;
  const searchHeight = searchBottom - searchTop;
  if (searchWidth < 8 || searchHeight < 8) {
    note("window too small");
    return { kind: "none" };
  }

  const analysisSize = options.analysisSize ?? 260;
  const scale = Math.min(1, analysisSize / Math.max(searchWidth, searchHeight));
  const width = Math.max(8, Math.round(searchWidth * scale));
  const height = Math.max(8, Math.round(searchHeight * scale));
  const scaleX = searchWidth / width;
  const scaleY = searchHeight / height;
  const pixels = new Uint8ClampedArray(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    const sy0 = searchTop + Math.floor(y * scaleY);
    const sy1 = Math.max(sy0 + 1, Math.min(searchBottom, searchTop + Math.floor((y + 1) * scaleY)));
    for (let x = 0; x < width; x += 1) {
      const sx0 = searchLeft + Math.floor(x * scaleX);
      const sx1 = Math.max(sx0 + 1, Math.min(searchRight, searchLeft + Math.floor((x + 1) * scaleX)));
      let r = 0;
      let g = 0;
      let b = 0;
      let count = 0;
      for (let sy = sy0; sy < sy1; sy += 1) {
        for (let sx = sx0; sx < sx1; sx += 1) {
          const offset = (sy * image.width + sx) * image.channels;
          r += image.data[offset];
          g += image.data[offset + 1];
          b += image.data[offset + 2];
          count += 1;
        }
      }
      const target = (y * width + x) * 3;
      pixels[target] = r / count;
      pixels[target + 1] = g / count;
      pixels[target + 2] = b / count;
    }
  }

  const relative = {
    x: (textBox.x - searchLeft) / scaleX,
    y: (textBox.y - searchTop) / scaleY,
    w: textBox.w / scaleX,
    h: textBox.h / scaleY,
  };

  const [pr, pg, pb] = paper;
  const colorTolerance = options.colorTolerance ?? 60;
  const threshold = Math.max(138, luminance(pr, pg, pb) - 52);
  const distanceToPaper = (offset: number) =>
    Math.sqrt((pixels[offset] - pr) ** 2 + (pixels[offset + 1] - pg) ** 2 + (pixels[offset + 2] - pb) ** 2);
  const isInterior = (offset: number) =>
    luminance(pixels[offset], pixels[offset + 1], pixels[offset + 2]) >= threshold &&
    distanceToPaper(offset) <= colorTolerance;

  // Seeds on a grid inside the box and on a ring just outside it. One seed
  // can sit inside a letter's counter, so several are tried and the best
  // enclosing component wins.
  const seeds: number[] = [];
  const pushSeed = (fx: number, fy: number) => {
    const x = Math.round(clamp(fx, 0, width - 1));
    const y = Math.round(clamp(fy, 0, height - 1));
    const offset = (y * width + x) * 3;
    if (isInterior(offset) && distanceToPaper(offset) <= 40) seeds.push(y * width + x);
  };
  for (let gy = 0; gy <= 4; gy += 1) {
    for (let gx = 0; gx <= 6; gx += 1) {
      pushSeed(relative.x + (relative.w * gx) / 6, relative.y + (relative.h * gy) / 4);
    }
  }
  for (let t = 0; t <= 6; t += 1) {
    pushSeed(relative.x + (relative.w * t) / 6, relative.y - 2);
    pushSeed(relative.x + (relative.w * t) / 6, relative.y + relative.h + 2);
    pushSeed(relative.x - 2, relative.y + (relative.h * t) / 6);
    pushSeed(relative.x + relative.w + 2, relative.y + (relative.h * t) / 6);
  }
  if (seeds.length === 0) {
    note("no light pixel in or around the text box");
    return { kind: "none" };
  }

  const textArea = Math.max(1, relative.w * relative.h);
  const claimed = new Uint8Array(width * height);
  const queue = new Int32Array(width * height);
  let best: { component: Uint8Array; count: number; touchedEdges: number } | null = null;
  let leaks = 0;
  let floods = 0;
  for (const seed of seeds) {
    if (claimed[seed] || floods >= 8) continue;
    floods += 1;
    const visited = new Uint8Array(width * height);
    const component = new Uint8Array(width * height);
    let head = 0;
    let tail = 0;
    let count = 0;
    let edgeFlags = 0;
    queue[tail++] = seed;
    visited[seed] = 1;
    while (head < tail) {
      const index = queue[head++];
      if (!isInterior(index * 3)) continue;
      component[index] = 1;
      claimed[index] = 1;
      count += 1;
      const x = index % width;
      const y = (index - x) / width;
      if (x === 0) edgeFlags |= 1;
      if (x === width - 1) edgeFlags |= 2;
      if (y === 0) edgeFlags |= 4;
      if (y === height - 1) edgeFlags |= 8;
      const neighbours = [
        x > 0 ? index - 1 : -1,
        x < width - 1 ? index + 1 : -1,
        y > 0 ? index - width : -1,
        y < height - 1 ? index + width : -1,
      ];
      for (const next of neighbours) {
        if (next >= 0 && !visited[next]) {
          visited[next] = 1;
          queue[tail++] = next;
        }
      }
    }
    if (count < textArea * 0.28) continue;
    const touchedEdges = [1, 2, 4, 8].filter((flag) => edgeFlags & flag).length;
    if (count / (width * height) > 0.86 || touchedEdges >= 3) {
      leaks += 1;
      continue;
    }
    if (
      !best ||
      touchedEdges < best.touchedEdges ||
      (touchedEdges === best.touchedEdges && count > best.count)
    ) {
      best = { component, count, touchedEdges };
    }
  }
  if (!best) {
    note(leaks ? `${leaks} component(s) leak out of the window` : "components smaller than the text");
    return leaks ? { kind: "leak" } : { kind: "none" };
  }

  // Row spans: a glyph inside a row is covered as long as the interior
  // reaches both sides of it.
  const rows: { y: number; left: number; right: number }[] = [];
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  const sampleStep = Math.max(1, Math.floor(best.count / 4000));
  let seen = 0;
  for (let y = 0; y < height; y += 1) {
    let left = width;
    let right = -1;
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x;
      if (!best.component[index]) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      seen += 1;
      if (seen % sampleStep === 0) {
        rs.push(pixels[index * 3]);
        gs.push(pixels[index * 3 + 1]);
        bs.push(pixels[index * 3 + 2]);
      }
    }
    if (right >= left) rows.push({ y, left, right });
  }
  if (rows.length < 3) {
    note("degenerate component");
    return { kind: "none" };
  }
  const hull = rows.reduce((sum, row) => sum + row.right - row.left + 1, 0);
  const compactness = best.count / Math.max(1, hull);
  if (compactness < (options.minCompactness ?? 0.6)) {
    note(`not compact (${compactness.toFixed(2)}): spreading into artwork`);
    return { kind: "leak" };
  }
  const fr = median(rs);
  const fg = median(gs);
  const fb = median(bs);
  // Most of a balloon looks like the paper next to its text. A component
  // whose typical colour is something else escaped into the artwork.
  const drift = Math.sqrt((fr - pr) ** 2 + (fg - pg) ** 2 + (fb - pb) ** 2);
  if (drift > 40) {
    note(`interior colour drifts from the text background (${drift.toFixed(0)}): spreading into artwork`);
    return { kind: "leak" };
  }
  const leftEdge: Point[] = rows.map((row) => [row.left, row.y]);
  const rightEdge: Point[] = rows.map((row) => [row.right + 1, row.y + 1]);
  const toImage = ([x, y]: Point): Point => [
    Math.round((searchLeft + x * scaleX) * 10) / 10,
    Math.round((searchTop + y * scaleY) * 10) / 10,
  ];
  const polygon = [
    ...simplifyPolyline(leftEdge, 0.9),
    ...simplifyPolyline(rightEdge.reverse(), 0.9),
  ].map(toImage);
  return {
    kind: "found",
    touchedEdges: best.touchedEdges,
    result: {
      polygon,
      fillColor: toHex(fr, fg, fb),
      luma: luminance(fr, fg, fb),
      confidence: clamp(0.62 - best.touchedEdges * 0.12, 0, 1),
      compactness,
    },
  };
};

/**
 * Colour behind the glyphs, sampled inside the text box. The ring around a
 * tight detector box is often the balloon outline or artwork, the pixels
 * between the letters are not. Light surfaces use the brightest 30% (paper
 * between dark glyphs), dark surfaces the darkest 30%.
 */
export const sampleTextBackground = (image: RawImage, box: Box) => {
  const x0 = clamp(Math.floor(box.x), 0, image.width - 1);
  const y0 = clamp(Math.floor(box.y), 0, image.height - 1);
  const x1 = clamp(Math.ceil(box.x + box.w), x0 + 1, image.width);
  const y1 = clamp(Math.ceil(box.y + box.h), y0 + 1, image.height);
  const step = Math.max(1, Math.floor(Math.max(x1 - x0, y1 - y0) / 96));
  const samples: [number, number, number, number][] = [];
  for (let y = y0; y < y1; y += step) {
    for (let x = x0; x < x1; x += step) {
      const offset = (y * image.width + x) * image.channels;
      const r = image.data[offset];
      const g = image.data[offset + 1];
      const b = image.data[offset + 2];
      samples.push([luminance(r, g, b), r, g, b]);
    }
  }
  samples.sort((a, b) => a[0] - b[0]);
  const light = samples[Math.floor(samples.length / 2)][0] >= 128;
  const share = Math.max(1, Math.floor(samples.length * 0.3));
  const band = light ? samples.slice(samples.length - share) : samples.slice(0, share);
  const r = median(band.map((sample) => sample[1]));
  const g = median(band.map((sample) => sample[2]));
  const b = median(band.map((sample) => sample[3]));
  return {
    color: toHex(r, g, b),
    rgb: [r, g, b] as const,
    luma: luminance(r, g, b),
    /** Luminance spread (p90 - p10) of the band; small on flat paper. */
    spread: band[Math.floor(band.length * 0.9)][0] - band[Math.floor(band.length * 0.1)][0],
  };
};

/** Shoelace area of a polygon. */
export const polygonArea = (points: Point[]) => {
  let area = 0;
  for (let i = 0; i < points.length; i += 1) {
    const [x1, y1] = points[i];
    const [x2, y2] = points[(i + 1) % points.length];
    area += x1 * y2 - x2 * y1;
  }
  return Math.abs(area / 2);
};

// ---------------------------------------------------------------------------
// Text box snapping

export interface SnapResult {
  box: Box;
  /** 0-1: how well the ink blob matched the detector's box. */
  confidence: number;
  /** Median glyph height in image pixels. */
  glyphHeight: number;
}

/**
 * Detector boxes drift by a noticeable fraction of the page on real scans.
 * This looks for the cluster of dark glyphs nearest to the given box and
 * moves the box onto it, so cleaning and typesetting start from where the
 * text really is. Returns null when no plausible text blob is found.
 */
export const snapTextBoxToInk = (
  image: RawImage,
  box: Box,
  diagnostics?: string[],
): SnapResult | null => {
  const expandX = Math.max(20, box.w * 1.0);
  const expandY = Math.max(20, box.h * 1.0);
  const left = Math.floor(clamp(box.x - expandX, 0, image.width));
  const top = Math.floor(clamp(box.y - expandY, 0, image.height));
  const right = Math.ceil(clamp(box.x + box.w + expandX, 0, image.width));
  const bottom = Math.ceil(clamp(box.y + box.h + expandY, 0, image.height));
  const searchWidth = right - left;
  const searchHeight = bottom - top;
  if (searchWidth < 8 || searchHeight < 8) return null;

  const scale = Math.min(1, 420 / Math.max(searchWidth, searchHeight));
  const width = Math.max(8, Math.round(searchWidth * scale));
  const height = Math.max(8, Math.round(searchHeight * scale));
  const scaleX = searchWidth / width;
  const scaleY = searchHeight / height;

  // Ink = clearly dark pixels. (White-on-black lettering is handled by the
  // dark-balloon path; it is rare enough not to snap.)
  const ink = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    const sy = Math.min(image.height - 1, top + Math.floor((y + 0.5) * scaleY));
    for (let x = 0; x < width; x += 1) {
      const sx = Math.min(image.width - 1, left + Math.floor((x + 0.5) * scaleX));
      const offset = (sy * image.width + sx) * image.channels;
      const luma = luminance(image.data[offset], image.data[offset + 1], image.data[offset + 2]);
      if (luma < 105) ink[y * width + x] = 1;
    }
  }

  const relativeW = box.w / scaleX;
  const relativeH = box.h / scaleY;

  // Keep only glyph-sized ink components. Balloon outlines, panel borders and
  // hair are far larger than a letter, and they would otherwise absorb the
  // lettering into one huge blob.
  const componentLabels = new Int32Array(width * height);
  const componentQueue = new Int32Array(width * height);
  const maxGlyphW = Math.max(3, relativeW * 0.6);
  const maxGlyphH = Math.max(3, relativeH * 0.95);
  const glyphHeights: number[] = [];
  let dropped = 0;
  for (let start = 0; start < componentLabels.length; start += 1) {
    if (!ink[start] || componentLabels[start]) continue;
    let head = 0;
    let tail = 0;
    componentQueue[tail++] = start;
    componentLabels[start] = 1;
    let minX = width;
    let maxX = -1;
    let minY = height;
    let maxY = -1;
    while (head < tail) {
      const index = componentQueue[head++];
      const x = index % width;
      const y = (index - x) / width;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      const neighbours = [x > 0 ? index - 1 : -1, x < width - 1 ? index + 1 : -1, y > 0 ? index - width : -1, y < height - 1 ? index + width : -1];
      for (const next of neighbours) {
        if (next >= 0 && ink[next] && !componentLabels[next]) {
          componentLabels[next] = 1;
          componentQueue[tail++] = next;
        }
      }
    }
    if (maxX - minX + 1 > maxGlyphW || maxY - minY + 1 > maxGlyphH) {
      // Not a letter: erase the whole component from the ink mask.
      for (let i = 0; i < tail; i += 1) ink[componentQueue[i]] = 0;
      dropped += 1;
    } else if (tail >= 3) {
      glyphHeights.push(maxY - minY + 1);
    }
  }
  diagnostics?.push(`snap: dropped ${dropped} oversized ink component(s)`);
  if (glyphHeights.length === 0) {
    diagnostics?.push("snap: no glyph-sized ink");
    return null;
  }

  // Merge glyphs into text blobs. Letters in a word sit closer than a glyph
  // height apart and lines of one balloon are stacked within about half a
  // glyph height, so the dilation radii follow the measured glyph size.
  const glyphHeight = median(glyphHeights);
  const rx = Math.round(clamp(glyphHeight * 0.9, 2, 14));
  const ry = Math.round(clamp(glyphHeight * 0.8, 2, 12));
  diagnostics?.push(`snap: glyph height ${(glyphHeight * scaleY).toFixed(0)} px, merge radii ${rx}x${ry}`);
  const dilated = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (!ink[y * width + x]) continue;
      for (let dy = -ry; dy <= ry; dy += 1) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -rx; dx <= rx; dx += 1) {
          const nx = x + dx;
          if (nx < 0 || nx >= width) continue;
          dilated[ny * width + nx] = 1;
        }
      }
    }
  }

  // Connected components of the dilated mask.
  const labels = new Int32Array(width * height);
  const queue = new Int32Array(width * height);
  type Blob = { minX: number; minY: number; maxX: number; maxY: number; area: number; inkCount: number; touchesEdge: boolean };
  const blobs: Blob[] = [];
  for (let start = 0; start < labels.length; start += 1) {
    if (!dilated[start] || labels[start]) continue;
    const label = blobs.length + 1;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    labels[start] = label;
    const blob: Blob = { minX: width, minY: height, maxX: -1, maxY: -1, area: 0, inkCount: 0, touchesEdge: false };
    while (head < tail) {
      const index = queue[head++];
      const x = index % width;
      const y = (index - x) / width;
      blob.area += 1;
      if (ink[index]) blob.inkCount += 1;
      if (x < blob.minX) blob.minX = x;
      if (x > blob.maxX) blob.maxX = x;
      if (y < blob.minY) blob.minY = y;
      if (y > blob.maxY) blob.maxY = y;
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) blob.touchesEdge = true;
      const neighbours = [x > 0 ? index - 1 : -1, x < width - 1 ? index + 1 : -1, y > 0 ? index - width : -1, y < height - 1 ? index + width : -1];
      for (const next of neighbours) {
        if (next >= 0 && dilated[next] && !labels[next]) {
          labels[next] = label;
          queue[tail++] = next;
        }
      }
    }
    blobs.push(blob);
  }

  const relative = { x: (box.x - left) / scaleX, y: (box.y - top) / scaleY, w: relativeW, h: relativeH };
  const cx = relative.x + relative.w / 2;
  const cy = relative.y + relative.h / 2;
  let best: { blob: Blob; score: number } | null = null;
  const note = (message: string) => diagnostics?.push(`snap: ${message}`);
  for (const blob of blobs) {
    const bw = blob.maxX - blob.minX + 1;
    const bh = blob.maxY - blob.minY + 1;
    if (blob.area < 12) continue;
    const describe = () => `blob ${Math.round(bw * scaleX)}x${Math.round(bh * scaleY)} at ${Math.round(left + blob.minX * scaleX)},${Math.round(top + blob.minY * scaleY)}`;
    if (blob.touchesEdge) {
      note(`${describe()} touches window edge`);
      continue;
    }
    // Lettering blobs are moderately dense; outlines and hair are sparse or solid.
    const density = blob.inkCount / Math.max(1, bw * bh);
    if (density < 0.06 || density > 0.7) {
      note(`${describe()} density ${density.toFixed(2)} out of range`);
      continue;
    }
    // Size within a sane range of the detector's box.
    if (bw < relative.w * 0.3 || bw > relative.w * 2.6 || bh < relative.h * 0.25 || bh > relative.h * 2.6) {
      note(`${describe()} size mismatch vs box ${Math.round(box.w)}x${Math.round(box.h)}`);
      continue;
    }
    const iw = Math.max(0, Math.min(blob.maxX + 1, relative.x + relative.w) - Math.max(blob.minX, relative.x));
    const ih = Math.max(0, Math.min(blob.maxY + 1, relative.y + relative.h) - Math.max(blob.minY, relative.y));
    const intersection = iw * ih;
    const iou = intersection / Math.max(1, bw * bh + relative.w * relative.h - intersection);
    const bcx = (blob.minX + blob.maxX + 1) / 2;
    const bcy = (blob.minY + blob.maxY + 1) / 2;
    const distance = Math.hypot((bcx - cx) / Math.max(1, relative.w), (bcy - cy) / Math.max(1, relative.h));
    const sizeMatch = 1 - Math.min(1, Math.abs(Math.log((bw * bh) / Math.max(1, relative.w * relative.h))) / 1.5);
    if (distance > 1.4) {
      note(`${describe()} too far (${distance.toFixed(2)} box widths)`);
      continue;
    }
    const score = iou * 2 + sizeMatch * 0.5 - distance * 0.4;
    note(`${describe()} iou ${iou.toFixed(2)} dist ${distance.toFixed(2)} score ${score.toFixed(2)}`);
    if (!best || score > best.score) best = { blob, score };
  }
  if (!best) {
    note("no candidate blob");
    return null;
  }

  const { blob } = best;
  // Undo the dilation so the box hugs the glyphs, plus a hair of padding.
  const padX = Math.max(1, rx * 0.5) * scaleX;
  const padY = Math.max(1, ry * 0.5) * scaleY;
  const snapped: Box = {
    x: left + (blob.minX + rx) * scaleX - padX,
    y: top + (blob.minY + ry) * scaleY - padY,
    w: Math.max(4, (blob.maxX - blob.minX + 1 - 2 * rx) * scaleX + padX * 2),
    h: Math.max(4, (blob.maxY - blob.minY + 1 - 2 * ry) * scaleY + padY * 2),
  };
  return {
    box: snapped,
    confidence: clamp(0.5 + best.score / 3, 0, 1),
    glyphHeight: glyphHeight * scaleY,
  };
};

// ---------------------------------------------------------------------------
// Fills. They mutate the raw buffer in place.

const paintSpan = (
  image: RawImage,
  y: number,
  left: number,
  right: number,
  rgb: readonly [number, number, number],
) => {
  if (y < 0 || y >= image.height) return;
  const x0 = clamp(Math.round(left), 0, image.width);
  const x1 = clamp(Math.round(right), 0, image.width);
  let offset = (y * image.width + x0) * image.channels;
  for (let x = x0; x < x1; x += 1) {
    image.data[offset] = rgb[0];
    image.data[offset + 1] = rgb[1];
    image.data[offset + 2] = rgb[2];
    if (image.channels === 4) image.data[offset + 3] = 255;
    offset += image.channels;
  }
};

export const fillPolygon = (image: RawImage, points: Point[], color: string) => {
  const rgb = hexToRgb(color);
  let minY = Infinity;
  let maxY = -Infinity;
  for (const [, y] of points) {
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  const y0 = clamp(Math.floor(minY), 0, image.height - 1);
  const y1 = clamp(Math.ceil(maxY), 0, image.height - 1);
  for (let y = y0; y <= y1; y += 1) {
    const scan = y + 0.5;
    const xs: number[] = [];
    for (let i = 0; i < points.length; i += 1) {
      const [x1, py1] = points[i];
      const [x2, py2] = points[(i + 1) % points.length];
      if (py1 === py2) continue;
      const inRange = py1 < py2 ? scan >= py1 && scan < py2 : scan >= py2 && scan < py1;
      if (!inRange) continue;
      xs.push(x1 + ((scan - py1) * (x2 - x1)) / (py2 - py1));
    }
    xs.sort((a, b) => a - b);
    for (let i = 0; i + 1 < xs.length; i += 2) {
      paintSpan(image, y, xs[i], xs[i + 1], rgb);
    }
  }
};

/** Scanline spans of a polygon, the same pixels `fillPolygon` paints. */
const polygonRowSpans = (image: RawImage, points: Point[], y: number): [number, number][] => {
  const scan = y + 0.5;
  const xs: number[] = [];
  for (let i = 0; i < points.length; i += 1) {
    const [x1, py1] = points[i];
    const [x2, py2] = points[(i + 1) % points.length];
    if (py1 === py2) continue;
    const inRange = py1 < py2 ? scan >= py1 && scan < py2 : scan >= py2 && scan < py1;
    if (!inRange) continue;
    xs.push(x1 + ((scan - py1) * (x2 - x1)) / (py2 - py1));
  }
  xs.sort((a, b) => a - b);
  const spans: [number, number][] = [];
  for (let i = 0; i + 1 < xs.length; i += 2) {
    spans.push([clamp(Math.round(xs[i]), 0, image.width), clamp(Math.round(xs[i + 1]), 0, image.width)]);
  }
  return spans;
};

/**
 * Paints a found interior without painting what crosses it. The polygon is
 * a row hull of the flood (it has to be, to cover the glyphs, which are holes
 * in the flood), so artwork reaching into the balloon between two interior
 * pixels of a row (a hand, hair, a neighbouring balloon's outline, hatching
 * past a dashed outline) lies inside it too. The rule that separates them:
 *
 * - inside `protect` (the glyph area) everything is painted;
 * - elsewhere, pixels that look like the paper are painted, and so is any
 *   clearly different shape enclosed by paper (lettering, specks);
 * - a clearly different shape joined to what lies outside the polygon is
 *   artwork and keeps its pixels, with its one-pixel anti-aliased fringe.
 *
 * "Clearly different" is the flood's own interior test (RGB distance 60,
 * luminance 52), so everything the flood would have walked through is paint.
 * Returns the number of pixels kept.
 */
export const fillPolygonPreservingArtwork = (
  image: RawImage,
  points: Point[],
  color: string,
  protect: Box,
) => {
  const rgb = hexToRgb(color);
  const fillLuma = luminance(rgb[0], rgb[1], rgb[2]);
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const [x, y] of points) {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  const x0 = clamp(Math.floor(minX), 0, image.width - 1);
  const x1 = clamp(Math.ceil(maxX) + 1, x0 + 1, image.width);
  const y0 = clamp(Math.floor(minY), 0, image.height - 1);
  const y1 = clamp(Math.ceil(maxY) + 1, y0 + 1, image.height);
  const width = x1 - x0;
  const height = y1 - y0;
  // 1 = inside the polygon, 2 = inside and clearly not paper.
  const cells = new Uint8Array(width * height);
  const distance = (offset: number) =>
    Math.sqrt(
      (image.data[offset] - rgb[0]) ** 2 + (image.data[offset + 1] - rgb[1]) ** 2 + (image.data[offset + 2] - rgb[2]) ** 2,
    );
  for (let y = y0; y < y1; y += 1) {
    for (const [left, right] of polygonRowSpans(image, points, y)) {
      for (let x = Math.max(left, x0); x < Math.min(right, x1); x += 1) {
        const offset = (y * image.width + x) * image.channels;
        const value = luminance(image.data[offset], image.data[offset + 1], image.data[offset + 2]);
        const distinct = distance(offset) > 60 || Math.abs(value - fillLuma) > 52;
        cells[(y - y0) * width + (x - x0)] = distinct ? 2 : 1;
      }
    }
  }
  const px0 = Math.floor(protect.x) - x0;
  const py0 = Math.floor(protect.y) - y0;
  const px1 = Math.ceil(protect.x + protect.w) - x0;
  const py1 = Math.ceil(protect.y + protect.h) - y0;
  const protectedCell = (x: number, y: number) => x >= px0 && x < px1 && y >= py0 && y < py1;

  // Distinct components (8-connected, so thin diagonal strokes stay whole)
  // that reach a pixel outside the polygon are artwork.
  const keep = new Uint8Array(width * height);
  const seen = new Uint8Array(width * height);
  const queue = new Int32Array(width * height);
  for (let start = 0; start < cells.length; start += 1) {
    if (cells[start] !== 2 || seen[start]) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    seen[start] = 1;
    let joined = false;
    while (head < tail) {
      const index = queue[head++];
      const x = index % width;
      const y = (index - x) / width;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          if (!dx && !dy) continue;
          const nx = x + dx;
          const ny = y + dy;
          const gx = x0 + nx;
          const gy = y0 + ny;
          if (gx < 0 || gy < 0 || gx >= image.width || gy >= image.height) continue;
          const inBox = nx >= 0 && ny >= 0 && nx < width && ny < height;
          const next = ny * width + nx;
          if (!inBox || cells[next] === 0) {
            // Outside the polygon: joined only if something is drawn there.
            const offset = (gy * image.width + gx) * image.channels;
            const value = luminance(image.data[offset], image.data[offset + 1], image.data[offset + 2]);
            if (distance(offset) > 60 || Math.abs(value - fillLuma) > 52) joined = true;
            continue;
          }
          if (cells[next] === 2 && !seen[next]) {
            seen[next] = 1;
            queue[tail++] = next;
          }
        }
      }
    }
    if (!joined) continue;
    for (let i = 0; i < tail; i += 1) keep[queue[i]] = 1;
  }
  // The anti-aliased edge of kept artwork stays with it.
  const fringe: number[] = [];
  for (let index = 0; index < keep.length; index += 1) {
    if (!keep[index]) continue;
    const x = index % width;
    const y = (index - x) / width;
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dx = -1; dx <= 1; dx += 1) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const next = ny * width + nx;
        if (cells[next] !== 1 || keep[next]) continue;
        const offset = ((y0 + ny) * image.width + x0 + nx) * image.channels;
        if (distance(offset) > 24) fringe.push(next);
      }
    }
  }
  for (const index of fringe) keep[index] = 1;

  let kept = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x;
      if (!cells[index]) continue;
      if (keep[index] && !protectedCell(x, y)) {
        kept += 1;
        continue;
      }
      const offset = ((y0 + y) * image.width + x0 + x) * image.channels;
      image.data[offset] = rgb[0];
      image.data[offset + 1] = rgb[1];
      image.data[offset + 2] = rgb[2];
      if (image.channels === 4) image.data[offset + 3] = 255;
    }
  }
  return kept;
};

export const fillEllipse = (image: RawImage, box: Box, color: string) => {
  const rgb = hexToRgb(color);
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  const rx = box.w / 2;
  const ry = box.h / 2;
  if (rx <= 0 || ry <= 0) return;
  const y0 = clamp(Math.floor(box.y), 0, image.height - 1);
  const y1 = clamp(Math.ceil(box.y + box.h), 0, image.height - 1);
  for (let y = y0; y <= y1; y += 1) {
    const t = (y + 0.5 - cy) / ry;
    if (t < -1 || t > 1) continue;
    const dx = rx * Math.sqrt(1 - t * t);
    paintSpan(image, y, cx - dx, cx + dx, rgb);
  }
};

export const fillRoundedRect = (
  image: RawImage,
  box: Box,
  radiusRatio: number,
  color: string,
) => {
  const rgb = hexToRgb(color);
  const radius = Math.min(box.w, box.h) * clamp(radiusRatio, 0, 0.5);
  const y0 = clamp(Math.floor(box.y), 0, image.height - 1);
  const y1 = clamp(Math.ceil(box.y + box.h), 0, image.height - 1);
  for (let y = y0; y <= y1; y += 1) {
    const scan = y + 0.5;
    if (scan < box.y || scan > box.y + box.h) continue;
    let inset = 0;
    if (radius > 0) {
      const fromTop = scan - box.y;
      const fromBottom = box.y + box.h - scan;
      const d = Math.min(fromTop, fromBottom);
      if (d < radius) {
        inset = radius - Math.sqrt(Math.max(0, radius * radius - (radius - d) ** 2));
      }
    }
    paintSpan(image, y, box.x + inset, box.x + box.w - inset, rgb);
  }
};

// ---------------------------------------------------------------------------
// Glyph inpainting (text on artwork)

/**
 * Removes lettering printed straight on artwork. Pixels that stand out from
 * the surroundings inside `box` (the glyphs), grown by a few pixels to take
 * their outline stroke along, are refilled from the outside inwards with the
 * average of their already known neighbours. On the smooth surfaces such
 * text usually sits on (skin, sky, gradients) the result is invisible; no
 * box or bubble is painted. Returns the number of pixels replaced.
 */
export const inpaintGlyphs = (image: RawImage, box: Box, lineHeight?: number) => {
  const unit = Math.max(4, lineHeight ?? Math.min(box.w, box.h));
  const grow = Math.max(2, Math.round(unit * 0.12));
  const pad = grow + 3;
  const x0 = clamp(Math.floor(box.x) - pad, 0, image.width - 1);
  const y0 = clamp(Math.floor(box.y) - pad, 0, image.height - 1);
  const x1 = clamp(Math.ceil(box.x + box.w) + pad, x0 + 1, image.width);
  const y1 = clamp(Math.ceil(box.y + box.h) + pad, y0 + 1, image.height);
  const width = x1 - x0;
  const height = y1 - y0;
  const ring = sampleRingColor(image, box, 0.12);
  const at = (x: number, y: number) => ((y0 + y) * image.width + x0 + x) * image.channels;

  // Glyph pixels: far from the surrounding surface, inside the box.
  const mask = new Uint8Array(width * height);
  const bx0 = Math.floor(box.x) - x0;
  const by0 = Math.floor(box.y) - y0;
  const bx1 = Math.ceil(box.x + box.w) - x0;
  const by1 = Math.ceil(box.y + box.h) - y0;
  for (let y = Math.max(0, by0); y < Math.min(height, by1); y += 1) {
    for (let x = Math.max(0, bx0); x < Math.min(width, bx1); x += 1) {
      const o = at(x, y);
      const value = luminance(image.data[o], image.data[o + 1], image.data[o + 2]);
      if (Math.abs(value - ring.luma) > 60) mask[y * width + x] = 1;
    }
  }
  // Artwork crossing the box (a panel line, a contour) reaches its edge and
  // is bigger than a letter; it stays.
  {
    const seen = new Uint8Array(width * height);
    const queue = new Int32Array(width * height);
    const letter = unit * 1.6;
    for (let start = 0; start < mask.length; start += 1) {
      if (!mask[start] || seen[start]) continue;
      let head = 0;
      let tail = 0;
      queue[tail++] = start;
      seen[start] = 1;
      let minX = width;
      let maxX = -1;
      let minY = height;
      let maxY = -1;
      while (head < tail) {
        const index = queue[head++];
        const x = index % width;
        const y = (index - x) / width;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        for (const next of [x > 0 ? index - 1 : -1, x < width - 1 ? index + 1 : -1, y > 0 ? index - width : -1, y < height - 1 ? index + width : -1]) {
          if (next >= 0 && mask[next] && !seen[next]) {
            seen[next] = 1;
            queue[tail++] = next;
          }
        }
      }
      const touchesBox = minX <= bx0 || minY <= by0 || maxX >= bx1 - 1 || maxY >= by1 - 1;
      const oversized = maxX - minX + 1 > letter * 4 || maxY - minY + 1 > letter;
      if (touchesBox && oversized) {
        for (let i = 0; i < tail; i += 1) mask[queue[i]] = 0;
      }
    }
  }
  // Grow to swallow anti-aliasing and the white/black outline of the letters.
  const grown = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (!mask[y * width + x]) continue;
      for (let dy = -grow; dy <= grow; dy += 1) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -grow; dx <= grow; dx += 1) {
          const nx = x + dx;
          if (nx >= 0 && nx < width) grown[ny * width + nx] = 1;
        }
      }
    }
  }
  // Onion-peel fill from the known border inwards.
  const channels = Math.min(3, image.channels);
  let unknown = grown.reduce((sum, value) => sum + value, 0);
  const total = unknown;
  for (let pass = 0; unknown > 0 && pass < width + height; pass += 1) {
    const fillNow: [number, number, number, number][] = [];
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        if (!grown[y * width + x]) continue;
        let r = 0;
        let g = 0;
        let b = 0;
        let n = 0;
        for (let dy = -1; dy <= 1; dy += 1) {
          for (let dx = -1; dx <= 1; dx += 1) {
            const nx = x + dx;
            const ny = y + dy;
            if ((dx === 0 && dy === 0) || nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
            if (grown[ny * width + nx]) continue;
            const o = at(nx, ny);
            r += image.data[o];
            g += image.data[o + 1];
            b += image.data[o + 2];
            n += 1;
          }
        }
        if (n > 0) fillNow.push([x, y, 0, 0], [r / n, g / n, b / n, 0]);
      }
    }
    if (fillNow.length === 0) break;
    for (let i = 0; i < fillNow.length; i += 2) {
      const [x, y] = fillNow[i];
      const [r, g, b] = fillNow[i + 1];
      const o = at(x, y);
      const rgb = [r, g, b];
      for (let c = 0; c < channels; c += 1) image.data[o + c] = rgb[c];
      grown[y * width + x] = 0;
      unknown -= 1;
    }
  }
  return total;
};
