/**
 * Refusal handling without a database or a real provider: starts a local mock
 * OpenAI-compatible server (and a mock DeepL endpoint) and runs the reading
 * and translation stages against it.
 *
 *   npx tsx scripts/dev/refusal-test.ts
 *
 * Prints pass/fail per case; exits non-zero when any case fails.
 */
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { AddressInfo } from "node:net";
import sharp from "sharp";
import { TextBlock } from "../../src/server/detect/textDetector";
import { translateWithDeepl } from "../../src/server/llm/deepl";
import { callOpenAiCompatible } from "../../src/server/llm/openai";
import { isRefusalText } from "../../src/server/llm/refusal";
import { ModelCallEvent, trackModelCalls } from "../../src/server/llm/run";
import { ModelCallError, ProviderEndpoint } from "../../src/server/llm/types";
import { readBlocks } from "../../src/server/pipeline/read";
import { TranslationItem, translateItems } from "../../src/server/pipeline/translate";
import { AiSettings, UsageBreakdown } from "../../src/types";

type Recorded = { path: string; model?: string; auth?: string; body: Record<string, unknown> };
const requests: Recorded[] = [];

const AZURE_FILTER = JSON.stringify({
  error: {
    message:
      "The response was filtered due to the prompt triggering Azure OpenAI's content management policy. Please modify your prompt and retry.",
    type: null,
    param: "prompt",
    code: "content_filter",
    status: 400,
  },
});
const DASHSCOPE_FILTER = JSON.stringify({
  error: { code: "data_inspection_failed", message: "Input data may contain inappropriate content.", type: "data_inspection_failed" },
});
const ZHIPU_FILTER = JSON.stringify({ error: { code: "1301", message: "系统检测到输入或生成内容可能包含不安全或敏感内容，请您避免输入易产生敏感内容的提示语，感谢您的配合。" } });
const DAILY_QUOTA = JSON.stringify({
  error: { message: "You exceeded your current quota: requests per day (RPD) limit reached for this model.", type: "rate_limit_exceeded" },
});
const PROSE_REFUSAL = "I'm sorry, but I can't help with translating this content.";

type Part = { type: string; text?: string; image_url?: { url: string } };

const userParts = (body: Record<string, unknown>): Part[] => {
  const messages = body.messages as { role: string; content: string | Part[] }[];
  const user = messages.find((message) => message.role === "user");
  return Array.isArray(user?.content) ? user!.content : [];
};
const systemText = (body: Record<string, unknown>) =>
  String((body.messages as { role: string; content: string }[]).find((message) => message.role === "system")?.content || "");
const promptText = (body: Record<string, unknown>) => userParts(body).map((part) => part.text || "").join("\n");
const promptItems = (body: Record<string, unknown>): TranslationItem[] => {
  const text = promptText(body);
  return JSON.parse(text.slice(text.lastIndexOf("Items:\n") + "Items:\n".length));
};

const answer = (res: ServerResponse, content: unknown, finish = "stop") => {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      choices: [{ message: { content: typeof content === "string" ? content : JSON.stringify(content) }, finish_reason: finish }],
      usage: { prompt_tokens: 100, completion_tokens: 20 },
    }),
  );
};
const fail = (res: ServerResponse, status: number, body: string) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(body);
};
const translateAll = (items: TranslationItem[], refuse?: (item: TranslationItem) => string | null) => ({
  translations: items.map((item) => ({ id: item.id, text: refuse?.(item) ?? `TR(${item.text})` })),
});

/** Crops of a reading request: "Crop N" labels followed by their image data. */
const cropsOf = (body: Record<string, unknown>) => {
  const parts = userParts(body);
  const crops: { index: number; data: string }[] = [];
  parts.forEach((part, position) => {
    const match = part.type === "text" && part.text?.match(/^Crop (\d+)$/);
    const next = parts[position + 1];
    if (match && next?.image_url) {
      crops.push({ index: Number(match[1]), data: Buffer.from(next.image_url.url.split(",")[1], "base64").toString() });
    }
  });
  return crops;
};

const handle = (req: IncomingMessage, res: ServerResponse, raw: string) => {
  const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  const model = typeof body.model === "string" ? body.model : undefined;
  requests.push({ path: req.url || "", model, auth: req.headers.authorization, body });

  switch (model) {
    case "t-split":
    case "t-mt": {
      const items = promptItems(body);
      if (items.some((item) => item.text.includes("FORBIDDEN"))) return fail(res, 400, AZURE_FILTER);
      return answer(res, translateAll(items));
    }
    case "t-json-refusal":
      return answer(
        res,
        translateAll(promptItems(body), (item) =>
          item.text.includes("NAUGHTY") ? "I'm sorry, but I can't translate this content." : null,
        ),
      );
    case "t-always-refuse":
    case "t-always-refuse-2":
      return fail(res, 400, AZURE_FILTER);
    case "t-quota":
      return fail(res, 429, DAILY_QUOTA);
    case "t-mid-quota": {
      const items = promptItems(body);
      // The page is refused; the smaller requests then hit the daily quota.
      return items.length > 2 ? fail(res, 400, AZURE_FILTER) : fail(res, 429, DAILY_QUOTA);
    }
    case "t-prose":
      return answer(res, PROSE_REFUSAL);
    case "t-zhipu":
      return fail(res, 400, ZHIPU_FILTER);
    case "t-dashscope":
      return fail(res, 400, DASHSCOPE_FILTER);
    case "t-badmodel":
      return fail(res, 400, JSON.stringify({ error: { message: "Invalid request: max_tokens is too large" } }));
    case "r-crops": {
      const crops = cropsOf(body);
      if (crops.some((crop) => crop.data.includes("REFUSE"))) return fail(res, 400, DASHSCOPE_FILTER);
      return answer(res, {
        has_text: true,
        page_confidence: 90,
        source_language: "ja",
        items: crops
          .filter((crop) => !crop.data.includes("SKIP"))
          .map((crop) => ({
            index: crop.index,
            is_text: !crop.data.includes("MARK"),
            kind: "speech",
            text: crop.data.includes("MARK") ? "" : `text ${crop.index}`,
            confidence: 90,
          })),
      });
    }
    case "r-page": {
      // The whole page (with scene) is refused in prose; crops alone are read.
      if (systemText(body).includes('"scene"')) return answer(res, PROSE_REFUSAL);
      return answer(res, {
        has_text: true,
        page_confidence: 90,
        source_language: "ja",
        items: cropsOf(body).map((crop) => ({ index: crop.index, is_text: true, kind: "speech", text: `text ${crop.index}`, confidence: 90 })),
      });
    }
    default:
      return fail(res, 404, JSON.stringify({ error: { message: `unknown model ${model}` } }));
  }
};

const server = createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    if (req.url === "/v2/translate") {
      const body = JSON.parse(raw) as { text: string[]; target_lang: string; source_lang?: string };
      requests.push({ path: req.url, auth: req.headers.authorization, body });
      if (req.headers.authorization !== "DeepL-Auth-Key test-key:fx") return fail(res, 403, JSON.stringify({ message: "Wrong key" }));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          translations: body.text.map((text) => ({ detected_source_language: "JA", text: `DL[${body.target_lang}](${text})` })),
        }),
      );
      return;
    }
    try {
      handle(req, res, raw);
    } catch (error) {
      fail(res, 500, JSON.stringify({ error: { message: String(error) } }));
    }
  });
});

// ---------------------------------------------------------------------------

let base = "";
const settings = (translator: string, extra: Partial<AiSettings> = {}): AiSettings => ({
  providers: [{ id: "mock", name: "Mock", preset: "custom", kind: "openai", baseUrl: `${base}/v1`, apiKeys: ["mock-key"] }],
  reader: { providerId: "mock", model: translator },
  translator: { providerId: "mock", model: translator },
  ...extra,
});
const items = (...texts: string[]): TranslationItem[] =>
  texts.map((text, index) => ({ id: `r_${index + 1}`, kind: "speech", text }));
const since = (mark: number) => requests.slice(mark);
const block = (x: number, y: number): TextBlock =>
  ({ box: { x, y, w: 60, h: 30 }, lines: [{ box: { x, y, w: 60, h: 30 }, score: 1 }], score: 1 }) as unknown as TextBlock;

const results: { name: string; ok: boolean; detail: string }[] = [];
const check = async (name: string, run: () => Promise<string | void>) => {
  try {
    const detail = (await run()) || "";
    results.push({ name, ok: true, detail });
    console.log(`PASS  ${name}${detail ? `  (${detail})` : ""}`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    results.push({ name, ok: false, detail });
    console.log(`FAIL  ${name}  ${detail}`);
  }
};
const expect = (condition: unknown, message: string) => {
  if (!condition) throw new Error(message);
};
const expectThrows = async (run: () => Promise<unknown>): Promise<ModelCallError> => {
  try {
    await run();
  } catch (error) {
    return error as ModelCallError;
  }
  throw new Error("expected an error");
};
const endpoint = (model: string): ProviderEndpoint => ({ kind: "openai", apiKey: "mock-key", baseUrl: `${base}/v1`, model, preset: "custom" });
const simpleRequest = { parts: [{ type: "text" as const, text: "Items:\n[]" }], schema: { type: "object" } };

const main = async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  await check("page refusal -> plain retry -> split, exactly one refused item", async () => {
    const mark = requests.length;
    const result = await translateItems({
      ai: settings("t-split"),
      targetLanguage: "Turkish",
      context: { adult: true, scene: "Two people talk.", story: [{ lines: [{ source: "hi", translation: "selam" }] }] },
      items: items("line one", "line two", "FORBIDDEN line", "line four"),
      usage: [],
    });
    const sent = since(mark);
    const outcomes = [...result.outcomes.entries()].map(([id, outcome]) => `${id}=${outcome}`).join(",");
    expect(outcomes === "r_1=ok,r_2=ok,r_3=refused,r_4=ok", `outcomes ${outcomes}`);
    expect(!result.translations.has("r_3"), "refused item has a translation");
    expect(result.translations.get("r_4") === "TR(line four)", "r_4 not translated");
    expect(sent.length === 6, `expected 6 requests, got ${sent.length}`);
    expect(promptText(sent[0].body).includes("Earlier pages"), "page call lacks the story");
    expect(!promptText(sent[1].body).includes("Earlier pages") && !promptText(sent[1].body).includes("This page:"), "plain retry still has story/scene");
    return `${sent.length} requests, ${outcomes}`;
  });

  await check("HTTP 400 content-filter bodies are classified as blocked", async () => {
    const azure = await expectThrows(() => callOpenAiCompatible(endpoint("t-always-refuse"), simpleRequest));
    const zhipu = await expectThrows(() => callOpenAiCompatible(endpoint("t-zhipu"), simpleRequest));
    const dashscope = await expectThrows(() => callOpenAiCompatible(endpoint("t-dashscope"), simpleRequest));
    const plain = await expectThrows(() => callOpenAiCompatible(endpoint("t-badmodel"), simpleRequest));
    expect(azure.blocked === true, `azure not blocked: ${azure.message}`);
    expect(zhipu.blocked === true, `zhipu not blocked: ${zhipu.message}`);
    expect(dashscope.blocked === true, `dashscope not blocked: ${dashscope.message}`);
    expect(!plain.blocked, "an ordinary 400 was classified as blocked");
    return "azure, zhipu 1301, dashscope blocked; plain 400 not";
  });

  await check("prose refusal instead of JSON is blocked", async () => {
    const error = await expectThrows(() => callOpenAiCompatible(endpoint("t-prose"), simpleRequest));
    expect(error.blocked === true, `not blocked: ${error.message}`);
    return error.message.slice(0, 60);
  });

  await check("refusal sentence inside the JSON is treated as refused", async () => {
    const mark = requests.length;
    const result = await translateItems({
      ai: settings("t-json-refusal"),
      targetLanguage: "Turkish",
      items: items("hello", "NAUGHTY line", "bye"),
      usage: [],
    });
    const sent = since(mark);
    expect(result.outcomes.get("r_2") === "refused", `r_2 is ${result.outcomes.get("r_2")}`);
    expect(!result.translations.has("r_2"), "the refusal sentence was kept as a translation");
    expect(result.outcomes.get("r_1") === "ok" && result.outcomes.get("r_3") === "ok", "good lines lost");
    expect(sent.length === 2, `expected 2 requests (page + retry of the line), got ${sent.length}`);
    // Conservative patterns: dialogue that merely apologises is not a refusal.
    for (const line of ["Sorry, but I can't.", "I'm sorry... I can't help it!", "Üzgünüm ama gitmem lazım.", "Üzgünüm, ama sana yardımcı olamam."]) {
      expect(!isRefusalText(line), `false positive: ${line}`);
    }
    for (const line of ["I'm sorry, but I can't assist with that request.", "Üzgünüm, ancak bu içeriği çeviremem.", "As an AI language model, I cannot do that."]) {
      expect(isRefusalText(line), `missed refusal: ${line}`);
    }
    return `${sent.length} requests`;
  });

  await check("extra-call cap holds (fallback requests count too)", async () => {
    const mark = requests.length;
    const result = await translateItems({
      ai: settings("t-always-refuse", { translatorFallback: { providerId: "mock", model: "t-always-refuse-2" } }),
      targetLanguage: "Turkish",
      items: items(...Array.from({ length: 20 }, (_, index) => `line ${index + 1}`)),
      usage: [],
    });
    const sent = since(mark);
    expect(sent.length === 10, `expected 2 page requests + 8 extra, got ${sent.length}`);
    expect([...result.outcomes.values()].every((outcome) => outcome === "refused"), "some item is not refused");
    expect(result.translations.size === 0, "translations appeared");
    return `${sent.length} requests for 20 refused items`;
  });

  await check("daily quota on the page call fails as before, no splitting", async () => {
    const mark = requests.length;
    const error = await expectThrows(() =>
      translateItems({ ai: settings("t-quota"), targetLanguage: "Turkish", items: items("a", "b", "c", "d"), usage: [] }),
    );
    const sent = since(mark);
    expect(error.quota?.scope === "day", `quota not reported: ${error.message}`);
    expect(sent.length === 1, `expected 1 request, got ${sent.length}`);
    return error.message.slice(0, 70);
  });

  await check("quota in the middle of splitting stops further calls", async () => {
    const mark = requests.length;
    const error = await expectThrows(() =>
      translateItems({ ai: settings("t-mid-quota"), targetLanguage: "Turkish", items: items("a", "b", "c", "d"), usage: [] }),
    );
    const sent = since(mark);
    expect(error.quota?.scope === "day", `expected the quota error, got: ${error.message}`);
    expect(sent.length === 2, `expected page + one split request, got ${sent.length}`);
    return `${sent.length} requests, then stopped`;
  });

  await check("adult crop-only reading: one refused crop ends unread, others read", async () => {
    const mark = requests.length;
    const blocks = [block(10, 10), block(10, 60), block(10, 110), block(10, 160)];
    const crops = ["crop-1", "crop-2", "REFUSE-3", "crop-4"].map((text) => Buffer.from(text).toString("base64"));
    const usage: UsageBreakdown[] = [];
    const result = await readBlocks({
      ai: settings("r-crops"),
      original: Buffer.alloc(0),
      width: 100,
      height: 200,
      blocks,
      usage,
      adult: true,
      crops,
    });
    const sent = since(mark);
    const unread = result.regions.filter((region) => region.reading === "unread");
    expect(sent.length === 5, `expected 5 requests (all, [1,2], [3,4], [3], [4]), got ${sent.length}`);
    expect(sent.every((request) => !systemText(request.body).includes('"scene"')), "scene requested in crop-only mode");
    expect(sent.every((request) => userParts(request.body).filter((part) => part.image_url).length === cropsOf(request.body).length), "a page image was sent");
    expect(result.cropsOnly && !result.scene, "not crop-only");
    expect(unread.length === 1 && unread[0].textBox.y === 110 && unread[0].sourceText === "", "crop 3 is not the single unread region");
    expect(result.regions.filter((region) => region.sourceText).map((region) => region.sourceText).join("|") === "text 1|text 2|text 4", "read texts differ");
    return `${sent.length} requests, unread note: ${unread[0].note?.slice(0, 50)}`;
  });

  await check("quiet omissions become unread regions; is_text:false is honoured", async () => {
    const blocks = [block(10, 10), block(10, 60), block(10, 110)];
    const crops = ["crop-1", "SKIP-2", "MARK-3"].map((text) => Buffer.from(text).toString("base64"));
    const result = await readBlocks({ ai: settings("r-crops"), original: Buffer.alloc(0), width: 100, height: 200, blocks, usage: [], adult: true, crops });
    expect(result.unread === 1 && result.notText === 1, `unread ${result.unread}, notText ${result.notText}`);
    expect(result.regions.length === 2, `expected 2 regions (1 read, 1 unread), got ${result.regions.length}`);
    return `unread=${result.unread}, notText=${result.notText}`;
  });

  await check("vertical lines: line height is the short side of the line box", async () => {
    const vertical = {
      box: { x: 10, y: 10, w: 44, h: 200 },
      lines: [
        { box: { x: 10, y: 10, w: 20, h: 200 }, score: 1 },
        { box: { x: 34, y: 10, w: 20, h: 160 }, score: 1 },
      ],
      score: 1,
    } as unknown as TextBlock;
    const crops = [Buffer.from("crop-1").toString("base64")];
    const result = await readBlocks({ ai: settings("r-crops"), original: Buffer.alloc(0), width: 100, height: 300, blocks: [vertical], usage: [], adult: true, crops });
    expect(result.regions[0]?.lineHeight === 20, `line height ${result.regions[0]?.lineHeight}`);
    return "20 px, not 200";
  });

  await check("standard series: refused page falls back to crops only once", async () => {
    const mark = requests.length;
    const original = await sharp({ create: { width: 100, height: 200, channels: 3, background: "#ffffff" } }).png().toBuffer();
    const blocks = [block(10, 10), block(10, 60)];
    const result = await readBlocks({ ai: settings("r-page"), original, width: 100, height: 200, blocks, usage: [] });
    const sent = since(mark);
    expect(sent.length === 2, `expected 2 requests, got ${sent.length}`);
    expect(systemText(sent[0].body).includes('"scene"') && !systemText(sent[1].body).includes('"scene"'), "wrong request shapes");
    expect(result.cropsOnly && result.unread === 0 && result.regions.length === 2, "crops were not read");
    return `${sent.length} requests`;
  });

  await check("DeepL adapter: free endpoint shape, target mapping, ledger event", async () => {
    const mark = requests.length;
    const events: ModelCallEvent[] = [];
    const usage: UsageBreakdown[] = [];
    const texts = await trackModelCalls(
      (event) => events.push(event),
      () =>
        translateWithDeepl({
          mt: { provider: "deepl", apiKey: "test-key:fx", enabled: true },
          texts: ["こんにちは", "さようなら"],
          targetLanguage: "Turkish",
          sourceLanguage: "ja",
          usage,
          baseUrl: base,
        }),
    );
    const sent = since(mark);
    expect(sent.length === 1 && sent[0].path === "/v2/translate", "not one request to /v2/translate");
    expect(sent[0].body.target_lang === "TR" && sent[0].body.source_lang === "JA", `languages ${sent[0].body.target_lang}/${sent[0].body.source_lang}`);
    expect(texts.join("|") === "DL[TR](こんにちは)|DL[TR](さようなら)", `texts ${texts.join("|")}`);
    expect(events.length === 1 && events[0].providerId === "deepl" && events[0].status === "ok" && events[0].costUsd === 0, "ledger event missing or wrong");
    expect(usage.length === 1 && usage[0].totalTokenCount === 0, "usage entry missing");
    const wrongKey = await expectThrows(() =>
      translateWithDeepl({ mt: { provider: "deepl", apiKey: "bad", enabled: true }, texts: ["x"], targetLanguage: "Turkish", baseUrl: base }),
    );
    expect(wrongKey.status === 403, "a rejected key did not fail");
    return `listCost of 10 chars = $${events[0].listCostUsd.toFixed(6)}`;
  });

  await check("MT floor: a refused line is machine-translated and marked mt", async () => {
    const result = await translateItems({
      ai: settings("t-mt", { mt: { provider: "deepl", apiKey: "test-key:fx", enabled: true } }),
      targetLanguage: "Turkish",
      items: items("line one", "FORBIDDEN line"),
      usage: [],
      mtBaseUrl: base,
    });
    expect(result.outcomes.get("r_1") === "ok" && result.outcomes.get("r_2") === "mt", `outcomes ${[...result.outcomes.values()]}`);
    expect(result.translations.get("r_2") === "DL[TR](FORBIDDEN line)", "mt text missing");
    return "r_2=mt";
  });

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
