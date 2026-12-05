import { keyHint } from "@/lib/aiUsage";
import { AiMtSettings, UsageBreakdown } from "@/types";
import { reportModelCall } from "./run";
import { ModelCallError } from "./types";

/**
 * DeepL as a machine-translation floor: it only sees lines that every
 * configured model refused or failed, sends them in one request and has no
 * notion of context, speakers or tone. Plain `fetch`, no SDK.
 *
 * Ledger: DeepL bills characters, not tokens, so its calls are recorded with
 * zero tokens and the character count only shows up as cost: list price
 * $25 per million source characters (DeepL API Pro), charged as $0 on free
 * keys (":fx").
 */

export const DEEPL_PROVIDER_ID = "deepl";
const LIST_USD_PER_CHAR = 25 / 1_000_000;

/** DeepL target codes for the language names the app uses ("Turkish"). */
const DEEPL_TARGET: Record<string, string> = {
  turkish: "TR",
  türkçe: "TR",
  english: "EN-US",
  german: "DE",
  french: "FR",
  spanish: "ES",
  italian: "IT",
  portuguese: "PT-PT",
  "brazilian portuguese": "PT-BR",
  russian: "RU",
  polish: "PL",
  dutch: "NL",
  indonesian: "ID",
  japanese: "JA",
  korean: "KO",
  chinese: "ZH",
  ukrainian: "UK",
};

const DEEPL_SOURCE = new Set(["ja", "zh", "ko", "en", "de", "fr", "es", "it", "pt", "ru", "pl", "nl", "id", "tr", "uk"]);

/** The DeepL target code for a language name or BCP-47 tag, or undefined if DeepL lacks it. */
export const deeplTargetLanguage = (language: string) => {
  const key = language.trim().toLowerCase();
  if (DEEPL_TARGET[key]) return DEEPL_TARGET[key];
  const byCode = Object.values(DEEPL_TARGET).find((code) => code.toLowerCase() === key || code.toLowerCase().split("-")[0] === key);
  return byCode;
};

export const deeplBaseUrl = (apiKey: string) =>
  apiKey.trim().endsWith(":fx") ? "https://api-free.deepl.com" : "https://api.deepl.com";

export const mtConfigured = (mt?: AiMtSettings): mt is AiMtSettings => !!mt?.enabled && !!mt.apiKey.trim();

/**
 * Translates `texts` in one request; the result has the same order. Records
 * the call in the usage ledger and, when given, the page's usage.
 */
export const translateWithDeepl = async ({
  mt,
  texts,
  targetLanguage,
  sourceLanguage,
  usage,
  baseUrl,
}: {
  mt: AiMtSettings;
  texts: string[];
  targetLanguage: string;
  sourceLanguage?: string | null;
  usage?: UsageBreakdown[];
  /** Tests point this at a local server. */
  baseUrl?: string;
}): Promise<string[]> => {
  const target = deeplTargetLanguage(targetLanguage);
  if (!target) throw new ModelCallError(`DeepL does not translate into ${targetLanguage}`);
  const apiKey = mt.apiKey.trim();
  const source = sourceLanguage?.trim().toLowerCase().split("-")[0];
  const freeTier = apiKey.endsWith(":fx");
  const characters = texts.reduce((sum, text) => sum + text.length, 0);
  const listCostUsd = characters * LIST_USD_PER_CHAR;
  const costUsd = freeTier ? 0 : listCostUsd;
  const started = Date.now();
  const report = (status: "ok" | "rate_limited" | "quota_exhausted" | "error", error?: string) =>
    reportModelCall({
      stage: "translation",
      providerId: DEEPL_PROVIDER_ID,
      providerName: "DeepL",
      preset: "deepl",
      freeTier,
      model: "deepl",
      keyHint: keyHint(apiKey),
      status,
      error,
      usage: { inputTokens: 0, outputTokens: 0, reasoningTokens: 0 },
      costUsd: status === "ok" ? costUsd : 0,
      listCostUsd: status === "ok" ? listCostUsd : 0,
      durationMs: Date.now() - started,
    });

  let response: Response;
  try {
    response = await fetch(`${(baseUrl || deeplBaseUrl(apiKey)).replace(/\/+$/, "")}/v2/translate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `DeepL-Auth-Key ${apiKey}` },
      body: JSON.stringify({
        text: texts,
        target_lang: target,
        ...(source && DEEPL_SOURCE.has(source) ? { source_lang: source.toUpperCase() } : {}),
      }),
      signal: AbortSignal.timeout(60_000),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    report("error", message.slice(0, 500));
    throw new ModelCallError(`DeepL: ${message}`);
  }
  const raw = await response.text();
  if (!response.ok) {
    let message = raw.slice(0, 300);
    try {
      message = (JSON.parse(raw) as { message?: string }).message || message;
    } catch {
      // keep raw text
    }
    // 456: the character quota of the billing period is used up.
    const status = response.status === 456 ? "quota_exhausted" : response.status === 429 ? "rate_limited" : "error";
    report(status, `${response.status}: ${message}`.slice(0, 500));
    throw new ModelCallError(`DeepL ${response.status}: ${message}`, { status: response.status });
  }
  let translations: string[];
  try {
    const data = JSON.parse(raw) as { translations?: { text?: string }[] };
    translations = (data.translations || []).map((entry) => String(entry.text || ""));
  } catch {
    report("error", "DeepL returned something other than JSON");
    throw new ModelCallError("DeepL returned something other than JSON");
  }
  if (translations.length !== texts.length) {
    report("error", `DeepL returned ${translations.length} of ${texts.length} texts`);
    throw new ModelCallError(`DeepL returned ${translations.length} of ${texts.length} texts`);
  }
  report("ok");
  usage?.push({
    model: "deepl",
    provider: "DeepL",
    billingMode: "standard",
    promptTokenCount: 0,
    candidatesTokenCount: 0,
    thoughtsTokenCount: 0,
    totalTokenCount: 0,
    costUsd,
  });
  return translations;
};
