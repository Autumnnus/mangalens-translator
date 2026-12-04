import { fontSizeBounds, scaleLayout } from "@/layout/defaults";
import { FontSet } from "@/layout/fontEngine";
import { planRegion } from "@/layout/plan";
import { localeForLanguage } from "@/layout/typeset";
import { PageLayout, Region, RegionRenderInfo } from "@/layout/types";
import { RawImage } from "./mask";
import { MaskResolutions, planLayout, resolveMasks } from "./renderPage";

/**
 * How much text fits in each balloon, before and after translation.
 *
 * Before: the region's container is resolved the way the renderer does it
 * and the real typesetter is asked how many characters of ordinary
 * target-language text fit at a comfortable size. The translator gets that
 * number as a budget.
 *
 * After: the translated page is planned without painting, to find the lines
 * that ended up overflowing or clearly too small.
 */

/**
 * The comfortable size is 90% of the source-matched size (the largest auto
 * size, see fontSizeBounds). The renderer lands a little under the largest
 * size on most balloons because whole lines have to fit the curve; a budget
 * at the full size would ask for needlessly short translations.
 */
export const COMFORT_RATIO = 0.9;

/**
 * A translation set below 80% of the comfortable size (72% of the source
 * size) reads clearly smaller than the lettering around it: that, overflow,
 * or dropping under the region's minimum size asks for a shorter line.
 * Condensing to 90% at a normal size does not.
 */
export const SHORTEN_BELOW = 0.8;

/** Budgets above this are not a constraint worth stating. */
const MAX_BUDGET = 400;
/** Below this nothing meaningful fits; the region gets no budget. */
const MIN_BUDGET = 4;

/**
 * Ordinary running text in the target language, cut to length when
 * measuring. Word lengths matter as much as letter widths: Turkish words are
 * long, so a Turkish sample wraps worse than an English one of equal length.
 */
const SAMPLES: Record<string, string> = {
  tr: "Bunu sana daha önce de söylemiştim ama beni hiç dinlemedin. Şimdi ne yapacağımızı bilmiyorum, belki de her şey için artık çok geç kaldık. Yine de buradan birlikte çıkmanın bir yolunu bulacağız, söz veriyorum.",
  en: "I told you this before, but you never listened to me. Now I don't know what we are going to do, maybe it is already too late for all of it. Still, we will find a way to get out of here together, I promise.",
};

/**
 * Where a line breaks decides whether a word still fits, so one sample can
 * be off by a whole word per line in a small balloon. Each region is
 * measured with the sample started at a few different words; the median is
 * its budget.
 */
const SAMPLE_STARTS = 5;

const samplesFor = (targetLanguage?: string | null) => {
  const locale = localeForLanguage(targetLanguage).split("-")[0];
  const sample = SAMPLES[locale] || SAMPLES.en;
  const words = sample.split(" ");
  return Array.from({ length: SAMPLE_STARTS }, (_, index) => {
    const start = Math.floor((index * words.length) / SAMPLE_STARTS);
    const rotated = [...words.slice(start), ...words.slice(0, start)].join(" ");
    let text = rotated;
    while (text.length < MAX_BUDGET + 40) text = `${text} ${rotated}`;
    return text;
  });
};

/** The longest prefix of `sample` with at most `chars` characters that ends on a whole word. */
const cut = (sample: string, chars: number) => {
  if (sample.length <= chars) return sample;
  const end = sample.lastIndexOf(" ", chars);
  return (end > 0 ? sample.slice(0, end) : sample.slice(0, chars)).replace(/[\s,.]+$/, "");
};

/** Size the comfort and shorten thresholds refer to, in the layout's pixels. */
export const comfortableSize = (region: Region, pageWidth: number) => {
  if (region.style.fontSize !== "auto") return region.style.fontSize;
  const { min, max } = fontSizeBounds(region, pageWidth);
  return Math.max(min, max * COMFORT_RATIO);
};

const PLACEHOLDER = "x";

/**
 * Regions that will be translated stand in with a placeholder text while
 * containers are resolved and planned: cleaning, and the split of a shared
 * container, depend on which regions carry text.
 */
const withPlaceholders = (regions: Region[], ids: ReadonlySet<string>) =>
  regions.map((region) =>
    ids.has(region.id) && !region.translatedText.trim() ? { ...region, translatedText: PLACEHOLDER } : region,
  );

/**
 * Characters of ordinary text that fit each region at its comfortable size,
 * with normal spacing and no hyphenation. `layout` must be in the pixel
 * space of the image its masks were resolved against. Regions with
 * unresolved ("auto") masks, hidden regions and regions where too little
 * fits get no entry.
 */
export const measureCapacities = ({
  layout,
  fonts,
  ids,
}: {
  layout: PageLayout;
  fonts: FontSet;
  ids: ReadonlySet<string>;
}): Map<string, number> => {
  const capacities = new Map<string, number>();
  const samples = samplesFor(layout.meta.targetLanguage);
  const context = { ...layout, regions: withPlaceholders(layout.regions, ids) };
  for (const region of context.regions) {
    if (!ids.has(region.id) || region.hidden || region.mask.type === "auto") continue;
    const size = comfortableSize(region, layout.width);
    const fits = (text: string) => {
      const plan = planRegion(
        { ...region, translatedText: text, style: { ...region.style, fontSize: size } },
        context,
        fonts,
      );
      return !plan.info.overflow && !plan.info.lines.some((line) => line.endsWith("-"));
    };
    // Largest length of each sample that fits; wrapping makes it nearly monotonic.
    const lengths = samples.map((sample) => {
      if (!fits(cut(sample, MIN_BUDGET))) return 0;
      if (fits(cut(sample, MAX_BUDGET))) return Infinity;
      let low = MIN_BUDGET;
      let high = MAX_BUDGET;
      while (high - low > 1) {
        const middle = Math.floor((low + high) / 2);
        if (fits(cut(sample, middle))) low = middle;
        else high = middle;
      }
      return cut(sample, low).length;
    });
    const median = [...lengths].sort((a, b) => a - b)[Math.floor(lengths.length / 2)];
    if (median >= MIN_BUDGET && Number.isFinite(median)) capacities.set(region.id, median);
  }
  return capacities;
};

/**
 * Capacity of every region in `ids` on a page image. Containers are
 * resolved like the renderer does; the results are collected in
 * `resolutions` so the final render can reuse them instead of searching
 * the pixels again.
 */
export const estimateCapacities = ({
  raw,
  layout,
  fonts,
  ids,
  resolutions,
}: {
  raw: RawImage;
  layout: PageLayout;
  fonts: FontSet;
  ids: ReadonlySet<string>;
  resolutions: MaskResolutions;
}): Map<string, number> => {
  const scaled = scaleLayout(layout, raw.width, raw.height);
  const ordered = [...scaled.regions].sort((a, b) => a.order - b.order);
  const { resolved } = resolveMasks(raw, withPlaceholders(ordered, ids), resolutions);
  return measureCapacities({ layout: { ...scaled, regions: resolved }, fonts, ids });
};

export interface RegionFit {
  info: RegionRenderInfo;
  /** Comfortable size of the region, same pixel space as `info.fontSize`. */
  comfortable: number;
  /** The region's minimum auto size. */
  min: number;
}

/** How every translated region would be typeset now, without painting anything. */
export const measureFits = ({
  raw,
  layout,
  fonts,
  resolutions,
}: {
  raw: RawImage;
  layout: PageLayout;
  fonts: FontSet;
  resolutions: MaskResolutions;
}): Map<string, RegionFit> => {
  const scaled = scaleLayout(layout, raw.width, raw.height);
  const ordered = [...scaled.regions].sort((a, b) => a.order - b.order);
  const { resolved, facts } = resolveMasks(raw, ordered, resolutions);
  const plans = planLayout({ ...scaled, regions: resolved }, fonts, facts);
  return new Map(
    plans.map((plan) => [
      plan.region.id,
      {
        info: plan.info,
        comfortable: comfortableSize(plan.region, scaled.width),
        min: fontSizeBounds(plan.region, scaled.width).min,
      },
    ]),
  );
};

/** The line is set too small or does not fit at all. */
export const fitsPoorly = (fit: RegionFit) =>
  fit.info.overflow || fit.info.fontSize < fit.min - 0.15 || fit.info.fontSize < fit.comfortable * SHORTEN_BELOW;

/**
 * A shorter line is only worth its loss of nuance when it fits clearly
 * better: it fits where the original overflowed, or it is set at least 8%
 * larger.
 */
export const fitsBetter = (candidate: RegionFit, original: RegionFit) =>
  !candidate.info.overflow &&
  (original.info.overflow || candidate.info.fontSize >= original.info.fontSize * 1.08);
