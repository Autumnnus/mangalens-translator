/**
 * Balloon budgets and the shorten round without a database or a real
 * provider: the synthetic page from scripts/fixtures/make-test-page.mjs goes
 * through the real detector, capacity estimate, translation (against a local
 * mock OpenAI-compatible server) and fit check.
 *
 *   npx tsx scripts/dev/capacity-test.ts [--out <dir>]
 *
 * Prints the budgets next to the source lengths, pass/fail per case, and
 * with --out renders the page before and after the shorten round. Exits
 * non-zero when any case fails.
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createLayout, createRegion } from "../../src/layout/defaults";
import { FontSet } from "../../src/layout/fontEngine";
import { PageLayout, Region, RegionKind } from "../../src/layout/types";
import { detectTextBlocks } from "../../src/server/detect/textDetector";
import { CallBudget, createCallBudget } from "../../src/server/llm/types";
import { translateRegions, translateWithFit, TranslateWithFitResult } from "../../src/server/pipeline/fit";
import { shortenItems, SHORTEN_MARKER } from "../../src/server/pipeline/translate";
import { loadServerFonts } from "../../src/server/render/fonts";
import { renderPage } from "../../src/server/render/renderPage";
import { AiSettings, UsageBreakdown } from "../../src/types";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 1) {
  if (process.argv[i].startsWith("--")) args.set(process.argv[i].slice(2), process.argv[i + 1] ?? "");
}

// --- the fixture's lettering, by where it sits on the page -----------------

type Known = { id: string; kind: RegionKind; centre: [number, number]; source: string; tr: string };
const KNOWN: Known[] = [
  { id: "r_caption", kind: "caption", centre: [1110, 150], source: "THREE DAYS LATER, AT THE OLD HARBOR", tr: "Üç gün sonra, eski limanda" },
  { id: "r_speech", kind: "speech", centre: [380, 300], source: "I NEVER THOUGHT IT WOULD END LIKE THIS.", tr: "Böyle biteceğini hiç düşünmemiştim." },
  { id: "r_shout", kind: "speech", centre: [820, 740], source: "RUN! NOW!", tr: "KAÇ! HEMEN!" },
  { id: "r_cellar", kind: "speech", centre: [360, 1300], source: "DID YOU HEAR THAT SOUND FROM THE CELLAR?", tr: "Kilerden gelen o sesi sen de duydun mu?" },
  { id: "r_thought", kind: "thought", centre: [1040, 1260], source: "maybe it was just the wind...", tr: "belki de sadece rüzgârdı..." },
  { id: "r_sfx", kind: "sfx", centre: [1040, 1700], source: "BOOM", tr: "GÜM" },
  { id: "r_exit", kind: "label", centre: [250, 1740], source: "EXIT", tr: "ÇIKIŞ" },
];
const LONG =
  "Az önce aşağıdaki o eski, karanlık ve rutubetli kilerden gelen o tuhaf, ürkütücü ve insanın kulaklarını tırmalayan sesi sen de gerçekten duydun mu, yoksa ben mi hayal görüyorum?";
const SHORT = "Kilerden gelen o sesi sen de duydun mu?";
// Shorter by two characters: no better fit, must be discarded.
const BARELY_SHORTER = LONG.replace(" mi hayal", " hayal").replace("?", "");

// --- mock provider ----------------------------------------------------------

type Item = { id: string; kind: string; text?: string; translation?: string; max_chars?: number };
type Recorded = { model: string; shorten: boolean; items: Item[] };
const requests: Recorded[] = [];

const AZURE_FILTER = JSON.stringify({
  error: { message: "The response was filtered due to the prompt triggering Azure OpenAI's content management policy.", code: "content_filter", status: 400 },
});
const DAILY_QUOTA = JSON.stringify({
  error: { message: "You exceeded your current quota: requests per day (RPD) limit reached for this model.", type: "rate_limit_exceeded" },
});

const promptOf = (body: Record<string, unknown>) => {
  const messages = body.messages as { role: string; content: string | { type: string; text?: string }[] }[];
  const user = messages.find((message) => message.role === "user");
  return Array.isArray(user?.content) ? user!.content.map((part) => part.text || "").join("\n") : String(user?.content || "");
};
const itemsOf = (prompt: string): Item[] => JSON.parse(prompt.slice(prompt.lastIndexOf("Items:\n") + "Items:\n".length));

const answer = (res: ServerResponse, content: unknown) => {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20 } }));
};
const fail = (res: ServerResponse, status: number, body: string) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(body);
};
const translationOf = (id: string, long: boolean) => (long && id === "r_cellar" ? LONG : KNOWN.find((known) => known.id === id)?.tr ?? `TR(${id})`);

const handle = (_req: IncomingMessage, res: ServerResponse, raw: string) => {
  const body = JSON.parse(raw) as Record<string, unknown>;
  const model = String(body.model);
  const prompt = promptOf(body);
  const shorten = prompt.includes(SHORTEN_MARKER);
  const items = itemsOf(prompt);
  requests.push({ model, shorten, items });
  const long = model.startsWith("long");
  if (!shorten) {
    // The whole page is refused; halves go through (budgets must survive).
    if (model === "split" && items.length > 2) return fail(res, 400, AZURE_FILTER);
    return answer(res, { translations: items.map((item) => ({ id: item.id, text: translationOf(item.id, long) })) });
  }
  switch (model) {
    case "long":
    case "normal":
      return answer(res, { translations: items.map((item) => ({ id: item.id, text: item.id === "r_cellar" ? SHORT : item.translation })) });
    case "long-noimprove":
      return answer(res, { translations: items.map((item) => ({ id: item.id, text: BARELY_SHORTER })) });
    case "long-refuse":
      return fail(res, 400, AZURE_FILTER);
    case "long-apology":
      return answer(res, { translations: items.map((item) => ({ id: item.id, text: "I'm sorry, but I can't help with shortening this content." })) });
    case "long-quota":
      return fail(res, 429, DAILY_QUOTA);
    default:
      return fail(res, 404, JSON.stringify({ error: { message: `unknown model ${model}` } }));
  }
};

const server = createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    try {
      handle(req, res, raw);
    } catch (error) {
      fail(res, 500, JSON.stringify({ error: { message: String(error) } }));
    }
  });
});

// --- harness ----------------------------------------------------------------

let base = "";
const settings = (model: string): AiSettings => ({
  providers: [{ id: "mock", name: "Mock", preset: "custom", kind: "openai", baseUrl: `${base}/v1`, apiKeys: ["mock-key"] }],
  reader: { providerId: "mock", model },
  translator: { providerId: "mock", model },
});

const results: { name: string; ok: boolean }[] = [];
const check = async (name: string, run: () => Promise<string | void>) => {
  try {
    const detail = (await run()) || "";
    results.push({ name, ok: true });
    console.log(`PASS  ${name}${detail ? `  (${detail})` : ""}`);
  } catch (error) {
    results.push({ name, ok: false });
    console.log(`FAIL  ${name}  ${error instanceof Error ? error.message : String(error)}`);
  }
};
const expect = (condition: unknown, message: string) => {
  if (!condition) throw new Error(message);
};

/** Same wiring as translatePage: shared budget, translate with budgets, one shorten call. */
const runPage = async ({
  model,
  original,
  layout,
  fonts,
  budget = createCallBudget(),
}: {
  model: string;
  original: Buffer;
  layout: PageLayout;
  fonts: FontSet;
  budget?: CallBudget;
}) => {
  const ai = settings(model);
  const usage: UsageBreakdown[] = [];
  const mark = requests.length;
  const result = await translateWithFit({
    original,
    layout,
    fonts,
    translate: (budgets) =>
      translateRegions({ settings: { ai, targetLanguage: "Turkish" }, regions: layout.regions, usage, budget, budgets }),
    shorten: (items) => shortenItems({ ai, targetLanguage: "Turkish", items, usage, budget }),
  });
  const sent = requests.slice(mark);
  return { result, sent, translationCalls: sent.filter((request) => !request.shorten), shortenCalls: sent.filter((request) => request.shorten) };
};

const textOf = (result: TranslateWithFitResult, id: string) => result.layout.regions.find((region) => region.id === id)?.translatedText;
const regionOf = (result: TranslateWithFitResult, id: string) => result.layout.regions.find((region) => region.id === id);

const main = async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const work = await mkdtemp(path.join(tmpdir(), "capacity-test-"));
  const pagePath = path.join(work, "page.jpg");
  execFileSync("node", [path.join(__dirname, "../fixtures/make-test-page.mjs"), pagePath], { stdio: "ignore" });
  const original = await readFile(pagePath);
  const detected = await detectTextBlocks(original);
  // Built like regionsFromReading: detector boxes, median line height.
  const regions: Region[] = detected.blocks.map((block, index) => {
    const cx = block.box.x + block.box.w / 2;
    const cy = block.box.y + block.box.h / 2;
    const known = [...KNOWN].sort(
      (a, b) => Math.hypot(a.centre[0] - cx, a.centre[1] - cy) - Math.hypot(b.centre[0] - cx, b.centre[1] - cy),
    )[0];
    const heights = block.lines.map((line) => Math.min(line.box.w, line.box.h)).sort((a, b) => a - b);
    return createRegion({
      id: known.id,
      kind: known.kind,
      order: index,
      textBox: block.box,
      sourceText: known.source,
      translatedText: "",
      source: "ai",
      textBoxPrecise: true,
      sourceLineHeight: heights[Math.floor(heights.length / 2)],
    });
  });
  const layout = createLayout(detected.width, detected.height, regions, { targetLanguage: "Turkish" });
  const fonts = await loadServerFonts();
  console.log(`fixture: ${regions.length} regions (${regions.map((region) => region.id).join(", ")})`);

  let normalRun: Awaited<ReturnType<typeof runPage>> | null = null;
  await check("budgets appear in the prompt with sensible values", async () => {
    const run = await runPage({ model: "normal", original, layout, fonts });
    normalRun = run;
    const page = run.translationCalls[0];
    expect(run.translationCalls.length === 1, `expected one translation call, got ${run.translationCalls.length}`);
    console.log("      region      source  budget  translation  (chars)");
    for (const region of regions) {
      const item = page.items.find((entry) => entry.id === region.id);
      const tr = textOf(run.result, region.id) || "";
      console.log(
        `      ${region.id.padEnd(11)} ${String(region.sourceText.length).padStart(6)}  ${String(item?.max_chars ?? "-").padStart(6)}  ${String(tr.length).padStart(11)}`,
      );
    }
    for (const item of page.items) {
      expect(item.max_chars === run.result.budgets.get(item.id), `${item.id}: prompt ${item.max_chars} vs estimate ${run.result.budgets.get(item.id)}`);
    }
    const budget = (id: string) => run.result.budgets.get(id) ?? 0;
    // Every balloon holds at least its natural translation; the big
    // three-line balloon holds more than the small two-line shout.
    for (const known of KNOWN.filter((entry) => entry.kind !== "sfx" && entry.kind !== "label")) {
      expect(budget(known.id) >= known.tr.length, `${known.id}: budget ${budget(known.id)} < natural translation ${known.tr.length}`);
      expect(budget(known.id) <= 300, `${known.id}: budget ${budget(known.id)} is implausibly large`);
    }
    expect(budget("r_cellar") > budget("r_shout"), "cellar balloon should hold more than the shout");
    return `${run.result.budgets.size} budgets, capacity estimate ${run.result.timings.capacityMs} ms`;
  });

  await check("text that fits triggers no shorten call", async () => {
    const run = normalRun!;
    expect(run.shortenCalls.length === 0, `${run.shortenCalls.length} shorten calls`);
    expect(run.result.shortened.length === 0, "something was shortened");
    return `fit check ${run.result.timings.fitMs} ms`;
  });

  await check("budgets survive a split", async () => {
    const run = await runPage({ model: "split", original, layout, fonts });
    expect(run.translationCalls.length >= 3, `expected page + halves, got ${run.translationCalls.length}`);
    const page = run.translationCalls[0];
    const pageBudgets = new Map(page.items.map((item) => [item.id, item.max_chars]));
    const later = run.translationCalls.slice(1).flatMap((request) => request.items);
    expect(new Set(later.map((item) => item.id)).size === page.items.length, "some item never went out after the split");
    for (const item of later) {
      expect(item.max_chars !== undefined && item.max_chars === pageBudgets.get(item.id), `${item.id}: ${item.max_chars} after the split, ${pageBudgets.get(item.id)} before`);
    }
    expect(run.result.layout.regions.every((region) => region.translatedText), "some region is untranslated");
    return `${run.translationCalls.length} translation requests, ${later.length} items with budgets after the split`;
  });

  let longRun: Awaited<ReturnType<typeof runPage>> | null = null;
  await check("over-long line: exactly one shorten call, the shorter line is kept", async () => {
    const run = await runPage({ model: "long", original, layout, fonts });
    longRun = run;
    expect(run.shortenCalls.length === 1, `${run.shortenCalls.length} shorten calls`);
    const asked = run.shortenCalls[0].items;
    expect(asked.some((item) => item.id === "r_cellar"), "cellar line not in the shorten call");
    const cellar = asked.find((item) => item.id === "r_cellar")!;
    expect(cellar.translation === LONG && cellar.text === undefined && cellar.max_chars === run.result.budgets.get("r_cellar"), "shorten item lacks translation or budget");
    expect(textOf(run.result, "r_cellar") === SHORT, `cellar is "${textOf(run.result, "r_cellar")}"`);
    expect(regionOf(run.result, "r_cellar")?.status?.shortened === true, "status.shortened not set");
    expect(regionOf(run.result, "r_cellar")?.status?.translation === "ok", "translation outcome lost");
    expect(textOf(run.result, "r_speech") === KNOWN[1].tr, "an untouched line changed");
    return `asked ${asked.map((item) => item.id).join(",")}; ${LONG.length} -> ${SHORT.length} chars (budget ${cellar.max_chars})`;
  });

  await check("a shorter line that does not fit better is discarded", async () => {
    const run = await runPage({ model: "long-noimprove", original, layout, fonts });
    expect(run.shortenCalls.length === 1, `${run.shortenCalls.length} shorten calls`);
    expect(textOf(run.result, "r_cellar") === LONG, "the barely shorter line replaced the original");
    expect(!regionOf(run.result, "r_cellar")?.status?.shortened, "marked shortened");
    return `${LONG.length} vs ${BARELY_SHORTER.length} chars, original kept`;
  });

  for (const [model, label] of [
    ["long-refuse", "refused (content filter)"],
    ["long-apology", "answered with a refusal sentence"],
    ["long-quota", "daily quota"],
  ] as const) {
    await check(`shorten call ${label}: page completes with the first translation`, async () => {
      const run = await runPage({ model, original, layout, fonts });
      expect(run.shortenCalls.length === 1, `${run.shortenCalls.length} shorten calls (no retries or splits allowed)`);
      expect(textOf(run.result, "r_cellar") === LONG, "first translation lost");
      expect(run.result.shortened.length === 0, "something was shortened");
      expect(run.result.layout.regions.every((region) => region.translatedText && region.status?.translation === "ok"), "page incomplete");
      return "1 shorten request, first translation kept";
    });
  }

  await check("budget used up: no shorten call, page completes", async () => {
    const run = await runPage({ model: "long", original, layout, fonts, budget: createCallBudget(0) });
    expect(run.shortenCalls.length === 0, `${run.shortenCalls.length} shorten calls sent`);
    expect(run.result.shortenRequested.includes("r_cellar"), "the round was not attempted");
    expect(textOf(run.result, "r_cellar") === LONG, "first translation lost");
    return "capped before sending";
  });

  await check("capacity-estimation error does not fail translation", async () => {
    const broken: FontSet = {
      ...fonts,
      resolve: () => {
        throw new Error("font engine exploded");
      },
    };
    const warn = console.warn;
    console.warn = () => {};
    try {
      const run = await runPage({ model: "long", original, layout, fonts: broken });
      expect(run.translationCalls.length === 1, "translation not sent");
      expect(run.translationCalls[0].items.every((item) => item.max_chars === undefined), "budgets sent despite the error");
      expect(run.shortenCalls.length === 0, "shorten round ran without a fit check");
      expect(run.result.layout.regions.every((region) => region.translatedText), "page incomplete");
      return "translated without budgets";
    } finally {
      console.warn = warn;
    }
  });

  // Renders before/after and the time the resolved masks save the renderer.
  const out = args.get("out");
  if (out && longRun) {
    await mkdir(out, { recursive: true });
    const after = (longRun as Awaited<ReturnType<typeof runPage>>).result;
    const before: PageLayout = {
      ...after.layout,
      regions: after.layout.regions.map((region) => (region.id === "r_cellar" ? { ...region, translatedText: LONG, status: { translation: "ok" } } : region)),
    };
    let started = Date.now();
    const plain = await renderPage({ original, layout: after.layout, fonts, format: "jpeg" });
    const plainMs = Date.now() - started;
    started = Date.now();
    const reused = await renderPage({ original, layout: after.layout, fonts, format: "jpeg", resolutions: after.resolutions });
    const reusedMs = Date.now() - started;
    const beforeRender = await renderPage({ original, layout: before, fonts, format: "jpeg" });
    await writeFile(path.join(out, "before-shorten.jpg"), beforeRender.image);
    await writeFile(path.join(out, "after-shorten.jpg"), reused.image);
    const same = plain.image.equals(reused.image);
    const info = (layout: PageLayout, id: string) => layout.regions.find((region) => region.id === id)?.render;
    const b = info(beforeRender.layout, "r_cellar");
    const a = info(reused.layout, "r_cellar");
    console.log(`\nrender: ${plainMs} ms searching masks, ${reusedMs} ms reusing them; identical output: ${same}`);
    console.log(`cellar before: ${b?.fontSize.toFixed(1)}px overflow=${b?.overflow} scaleX=${b?.scaleX} lines=${b?.lines.length}`);
    console.log(`cellar after:  ${a?.fontSize.toFixed(1)}px overflow=${a?.overflow} scaleX=${a?.scaleX} lines=${a?.lines.length}`);
    console.log(`wrote ${path.join(out, "before-shorten.jpg")} and ${path.join(out, "after-shorten.jpg")}`);
    if (!same) {
      results.push({ name: "render with reused masks matches a fresh render", ok: false });
      console.log("FAIL  render with reused masks matches a fresh render");
    }
  }

  server.close();
  const failed = results.filter((result) => !result.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
};

main().catch((error) => {
  console.error(error);
  server.close();
  process.exit(1);
});
