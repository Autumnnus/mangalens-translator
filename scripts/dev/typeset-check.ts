/**
 * Offline cleaning + typesetting check. No model is called: the real text
 * detector finds the blocks, the translations come from a JSON file, and the
 * page is rendered with the production renderer.
 *
 *   npx tsx scripts/dev/typeset-check.ts --image page.jpg --out /tmp/check/page
 *   npx tsx scripts/dev/typeset-check.ts --image page.jpg --texts texts.json --out /tmp/check/page
 *
 * Without --texts only the numbered block overlay (<out>_blocks.jpg) is
 * written, so the translations can be written per block number.
 *
 * texts.json is either an array (block order) or an object keyed by block
 * number ("1", "2", ...). A value is a string or { "text": "...", "kind":
 * "caption" }. Missing blocks and "" get an empty translation: the renderer
 * must leave them untouched.
 *
 * Outputs: <out>.jpg (render), <out>_debug.jpg (block numbers, masks, text
 * areas, typeset blocks), <out>.layout.json.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { createLayout, createRegion } from "../../src/layout/defaults";
import { maskToSvgPath } from "../../src/layout/svg";
import { PageLayout, REGION_KINDS, RegionKind } from "../../src/layout/types";
import { detectTextBlocks, TextBlock } from "../../src/server/detect/textDetector";
import { loadServerFonts } from "../../src/server/render/fonts";
import { renderPage } from "../../src/server/render/renderPage";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i];
  if (arg.startsWith("--")) {
    args.set(arg.slice(2), process.argv[i + 1] ?? "");
    i += 1;
  }
}

type TextEntry = { text: string; kind?: RegionKind };

const readTexts = async (file: string): Promise<Map<number, TextEntry>> => {
  const parsed = JSON.parse(await readFile(file, "utf8")) as unknown;
  const entries = new Map<number, TextEntry>();
  const add = (index: number, value: unknown) => {
    if (typeof value === "string") entries.set(index, { text: value });
    else if (value && typeof value === "object") {
      const item = value as { text?: unknown; kind?: unknown };
      const kind = REGION_KINDS.find((candidate) => candidate === item.kind);
      entries.set(index, { text: String(item.text ?? ""), kind });
    }
  };
  if (Array.isArray(parsed)) parsed.forEach((value, index) => add(index + 1, value));
  else if (parsed && typeof parsed === "object") {
    for (const [key, value] of Object.entries(parsed)) add(Number(key), value);
  }
  return entries;
};

const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;");

const blockOverlay = (blocks: TextBlock[], width: number, height: number) => {
  const size = Math.max(14, Math.round(width / 70));
  const shapes = blocks
    .map((block, index) => {
      const b = block.box;
      const lines = block.lines
        .map((line) => `<rect x="${line.box.x}" y="${line.box.y}" width="${line.box.w}" height="${line.box.h}" fill="none" stroke="#ff9500" stroke-width="1"/>`)
        .join("");
      return `${lines}<rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" fill="none" stroke="#ff3b30" stroke-width="2"/><text x="${b.x}" y="${Math.max(size, b.y - 3)}" font-size="${size}" font-family="sans-serif" font-weight="bold" fill="#ff3b30" stroke="#fff" stroke-width="3" paint-order="stroke">${index + 1}</text>`;
    })
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${shapes}</svg>`;
};

const debugOverlay = (layout: PageLayout, blockNumber: Map<string, number>) => {
  const size = Math.max(12, Math.round(layout.width / 90));
  const shapes = layout.regions
    .map((region) => {
      const t = region.textBox;
      const mask = maskToSvgPath(region.mask);
      const info = region.render;
      const label = `${blockNumber.get(region.id)}${info ? ` ${Math.round(info.fontSize)}px` : " -"}${info?.overflow ? " OVERFLOW" : ""}${info?.scaleX && info.scaleX < 1 ? ` x${info.scaleX.toFixed(2)}` : ""}`;
      return [
        `<rect x="${t.x}" y="${t.y}" width="${t.w}" height="${t.h}" fill="none" stroke="#ff3b30" stroke-width="1.5" stroke-dasharray="5 4"/>`,
        mask ? `<path d="${mask}" fill="none" stroke="#34c759" stroke-width="1.5"/>` : "",
        info ? `<rect x="${info.area.x}" y="${info.area.y}" width="${info.area.w}" height="${info.area.h}" fill="none" stroke="#007aff" stroke-width="1"/>` : "",
        `<text x="${t.x}" y="${Math.max(size, t.y - 3)}" font-size="${size}" font-family="sans-serif" fill="#ff3b30" stroke="#fff" stroke-width="3" paint-order="stroke">${escape(label)}</text>`,
      ].join("");
    })
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${layout.width}" height="${layout.height}">${shapes}</svg>`;
};

const main = async () => {
  const imagePath = args.get("image");
  const out = args.get("out");
  if (!imagePath || !out) throw new Error("usage: typeset-check.ts --image <file> [--texts <json>] --out <prefix>");
  await mkdir(path.dirname(out), { recursive: true });
  const original = await readFile(imagePath);
  const detected = await detectTextBlocks(original);
  const { width, height, blocks } = detected;
  console.log(`${path.basename(imagePath)} ${width}x${height}: ${detected.lines.length} lines, ${blocks.length} blocks (${detected.durationMs} ms)`);

  const numbered = await sharp(original)
    .rotate()
    .composite([{ input: Buffer.from(blockOverlay(blocks, width, height)), top: 0, left: 0 }])
    .jpeg({ quality: 85 })
    .toBuffer();
  await writeFile(`${out}_blocks.jpg`, numbered);
  blocks.forEach((block, index) => {
    const b = block.box;
    console.log(` #${index + 1} (${Math.round(b.x)},${Math.round(b.y)} ${Math.round(b.w)}x${Math.round(b.h)}) lines=${block.lines.length}`);
  });
  const textsPath = args.get("texts");
  if (!textsPath) return;

  const texts = await readTexts(textsPath);
  // Same construction as regionsFromReading (src/server/pipeline/translatePage.ts)
  // and the line height of parseReadAnswer (median detector line height).
  const blockNumber = new Map<string, number>();
  const regions = blocks.map((block, index) => {
    const entry = texts.get(index + 1);
    const heights = block.lines.map((line) => Math.min(line.box.w, line.box.h)).sort((a, b) => a - b);
    const region = createRegion({
      id: `r_${index + 1}`,
      kind: entry?.kind ?? "speech",
      order: index,
      textBox: block.box,
      sourceText: `block ${index + 1}`,
      translatedText: entry?.text ?? "",
      source: "ai",
      textBoxPrecise: true,
      sourceLineHeight: heights[Math.floor(heights.length / 2)],
    });
    blockNumber.set(region.id, index + 1);
    return region;
  });
  const layout = createLayout(width, height, regions, { targetLanguage: "Turkish" });
  const fonts = await loadServerFonts();
  const started = Date.now();
  const result = await renderPage({ original, layout, fonts, format: "jpeg" });
  console.log(`rendered in ${Date.now() - started} ms`);
  await writeFile(`${out}.jpg`, result.image);
  await writeFile(`${out}.layout.json`, JSON.stringify(result.layout, null, 2));
  const debug = await sharp(result.image)
    .composite([{ input: Buffer.from(debugOverlay(result.layout, blockNumber)), top: 0, left: 0 }])
    .jpeg({ quality: 85 })
    .toBuffer();
  await writeFile(`${out}_debug.jpg`, debug);
  for (const region of result.layout.regions) {
    const info = region.render;
    console.log(
      ` #${blockNumber.get(region.id)} ${region.kind} mask=${region.mask.type}` +
        (info
          ? ` font=${info.fontSize.toFixed(1)} lines=${info.lines.length} overflow=${info.overflow}` +
            (info.scaleX !== undefined ? ` scaleX=${info.scaleX.toFixed(2)}` : "") +
            (info.letterSpacing !== undefined ? ` ls=${info.letterSpacing.toFixed(3)}` : "") +
            ` | ${info.lines.join(" / ")}`
          : " (not typeset)"),
    );
    for (const line of info?.maskDiagnostics || []) console.log(`     ! ${line}`);
  }
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
