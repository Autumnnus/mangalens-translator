/**
 * The adult-series house rule (no family relations) without a database or a
 * real provider: the word check, the rewrite request against a local mock
 * OpenAI-compatible server, the prompt, and the attention count.
 *
 *   npx tsx scripts/dev/kinship-test.ts
 *
 * Prints pass/fail per case; exits non-zero when any case fails.
 */
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { AddressInfo } from "node:net";
import { kinshipTerms, stillHasKinship } from "../../src/layout/kinship";
import { Region } from "../../src/layout/types";
import { countAttention } from "../../src/server/pipeline/regionStatus";
import {
  buildTranslationPrompt,
  KINSHIP_MARKER,
  TranslationItem,
  translateItems,
} from "../../src/server/pipeline/translate";
import { AiSettings, UsageBreakdown } from "../../src/types";

const results: { name: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail = "") => results.push({ name, ok, detail });
const same = (a: string[], b: string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

// --- word check ------------------------------------------------------------

const termCases: { text: string; lang: string; expect: string[] }[] = [
  { text: "Ablacığım... daha fazla♥", lang: "Turkish", expect: ["ablacığım"] },
  { text: "ABİM beni izliyor!", lang: "Turkish", expect: ["abim"] },
  { text: "Anneciğim, kızın burada.", lang: "Turkish", expect: ["anneciğim"] },
  { text: "Üvey kardeşimle mi?!", lang: "tr", expect: ["üvey", "kardeşimle"] },
  { text: "Halam gelmeden bitirelim.", lang: "Turkish", expect: ["halam"] },
  { text: "Hala bitmedi mi? Son kez!", lang: "Turkish", expect: [] },
  { text: "Abide gibi duruyor, babacan biri.", lang: "Turkish", expect: [] },
  { text: "Kızım, gel buraya.", lang: "Turkish", expect: ["kızım"] },
  { text: "Onii-chan, daha sert!", lang: "Turkish", expect: ["onii-chan"] },
  { text: "Canım... dayanamıyorum♥", lang: "Turkish", expect: [] },
  { text: "Big sis wants it, Mom's not home.", lang: "English", expect: ["sis", "mom's"] },
  { text: "My stepsister and my brother-in-law", lang: "English", expect: ["stepsister", "brother-in-law"] },
  { text: "Harder, nee-san!", lang: "English", expect: ["nee-san"] },
  { text: "Don't stop, it feels so good", lang: "English", expect: [] },
  { text: "Ablacığım", lang: "Deutsch", expect: [] },
];
for (const { text, lang, expect } of termCases) {
  const found = kinshipTerms(text, lang);
  check(`terms ${lang}: ${text}`, same(found, expect), `found ${JSON.stringify(found)}, expected ${JSON.stringify(expect)}`);
}

check("hand-fixed line no longer flagged", !stillHasKinship("Canım, gel buraya", ["ablacığım"]));
check("unfixed line still flagged", stillHasKinship("Ablacığım, gel buraya", ["ablacığım"]));

// --- prompt ----------------------------------------------------------------

const promptItems: TranslationItem[] = [{ id: "r_1", kind: "speech", text: "気持ちいい" }];
const adultPrompt = buildTranslationPrompt({ targetLanguage: "Turkish", context: { adult: true }, items: promptItems });
const plainPrompt = buildTranslationPrompt({ targetLanguage: "Turkish", context: { adult: false }, items: promptItems });
check("adult prompt carries the house rule", adultPrompt.includes("no family relationships between characters"));
check("adult prompt names the Turkish words", adultPrompt.includes('"abla"'));
check("adult prompt asks for localisation, not literal", adultPrompt.includes("Do not translate literally") && !adultPrompt.includes("faithfully"));
check("non-adult prompt has neither", !plainPrompt.includes("family relationships") && !plainPrompt.includes("erotica"));
const englishPrompt = buildTranslationPrompt({ targetLanguage: "English", context: { adult: true }, items: promptItems });
check("English prompt has no Turkish word list", englishPrompt.includes("family relationships") && !englishPrompt.includes('"abla"'));

// --- rewrite request against a mock model ----------------------------------

type Part = { type: string; text?: string };
const requests: { model?: string; prompt: string }[] = [];
const promptOf = (body: Record<string, unknown>) => {
  const messages = body.messages as { role: string; content: string | Part[] }[];
  return messages
    .map((message) => (Array.isArray(message.content) ? message.content.map((part) => part.text || "").join("\n") : message.content))
    .join("\n");
};
const itemsOf = (prompt: string) => JSON.parse(prompt.slice(prompt.lastIndexOf("Items:\n") + "Items:\n".length)) as { id: string; text?: string; translation?: string }[];
const answer = (res: ServerResponse, content: unknown) => {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
};

/** First pass: "姉" lines come back with "Ablacığım"; the rewrite answer depends on the model. */
const handle = (_req: IncomingMessage, res: ServerResponse, raw: string) => {
  const body = JSON.parse(raw) as Record<string, unknown>;
  const model = String(body.model);
  const prompt = promptOf(body);
  requests.push({ model, prompt });
  const items = itemsOf(prompt);
  if (prompt.includes(KINSHIP_MARKER)) {
    return answer(res, {
      translations: items.map((item) => ({
        id: item.id,
        text: model === "k-stubborn" ? item.translation : String(item.translation).replace("Ablacığım", "Canım"),
      })),
    });
  }
  return answer(res, {
    translations: items.map((item) => ({ id: item.id, text: String(item.text).includes("姉") ? "Ablacığım... daha fazla♥" : "Çok güzel..." })),
  });
};

const server = createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    try {
      handle(req, res, raw);
    } catch (error) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: String(error) } }));
    }
  });
});

const run = async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const settings = (model: string): AiSettings => ({
    providers: [{ id: "mock", name: "Mock", preset: "custom", kind: "openai", baseUrl: `${base}/v1`, apiKeys: ["mock-key"] }],
    reader: { providerId: "mock", model },
    translator: { providerId: "mock", model },
  });
  const items: TranslationItem[] = [
    { id: "r_1", kind: "speech", text: "お姉ちゃん…もっと♥" },
    { id: "r_2", kind: "speech", text: "気持ちいい" },
  ];
  const translate = (model: string, adult: boolean) =>
    translateItems({ ai: settings(model), targetLanguage: "Turkish", context: { adult }, items, usage: [] as UsageBreakdown[] });

  let mark = requests.length;
  const fixed = await translate("k-model", true);
  const rewriteCalls = requests.slice(mark).filter((request) => request.prompt.includes(KINSHIP_MARKER));
  check("adult: one rewrite request for the flagged line only", rewriteCalls.length === 1 && itemsOf(rewriteCalls[0].prompt).length === 1, `${rewriteCalls.length} rewrite calls`);
  check("adult: rewritten line replaces the family word", fixed.translations.get("r_1") === "Canım... daha fazla♥", String(fixed.translations.get("r_1")));
  check("adult: nothing left flagged", fixed.kinship.size === 0);
  check("adult: clean line untouched", fixed.translations.get("r_2") === "Çok güzel...");

  mark = requests.length;
  const stubborn = await translate("k-stubborn", true);
  check("stubborn model: line kept and flagged", stubborn.translations.get("r_1") === "Ablacığım... daha fazla♥" && same(stubborn.kinship.get("r_1") || [], ["ablacığım"]));
  check("stubborn model: one rewrite request, no retry loop", requests.slice(mark).filter((request) => request.prompt.includes(KINSHIP_MARKER)).length === 1);

  mark = requests.length;
  const plain = await translate("k-model", false);
  check("non-adult: no rewrite request, no flag", requests.slice(mark).every((request) => !request.prompt.includes(KINSHIP_MARKER)) && plain.kinship.size === 0);

  // --- attention count ------------------------------------------------------
  const region = (id: string, translatedText: string, kinship?: string[]): Region =>
    ({
      id,
      kind: "speech",
      translatedText,
      sourceText: "x",
      status: kinship ? { translation: "ok", kinship } : { translation: "ok" },
    }) as unknown as Region;
  const flagged = countAttention([region("a", "Ablacığım...", ["ablacığım"]), region("b", "Canım")]);
  check("attention counts a flagged region", flagged?.kinship === 1, JSON.stringify(flagged));
  const fixedByHand = countAttention([region("a", "Canım...", ["ablacığım"])]);
  check("attention clears once fixed by hand", fixedByHand === undefined, JSON.stringify(fixedByHand));

  server.close();
};

run()
  .catch((error) => check("run", false, String(error)))
  .finally(() => {
    for (const result of results) console.log(`${result.ok ? "PASS" : "FAIL"}  ${result.name}${result.ok ? "" : `  — ${result.detail}`}`);
    const failed = results.filter((result) => !result.ok).length;
    console.log(`\n${results.length - failed}/${results.length} passed`);
    process.exit(failed ? 1 : 0);
  });
