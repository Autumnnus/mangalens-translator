import { LimitWindow, QuotaHit } from "@/lib/aiUsage";

/**
 * Provider-neutral model calls. The pipeline only speaks this interface; each
 * provider adapter translates it to its own wire format.
 */

export type ProviderKind = "gemini" | "openai";

export interface ImagePart {
  type: "image";
  mimeType: "image/jpeg" | "image/png" | "image/webp";
  /** Base64 without a data: prefix. */
  data: string;
}

export interface TextPart {
  type: "text";
  text: string;
}

export type MessagePart = TextPart | ImagePart;

export interface ModelRequest {
  system?: string;
  parts: MessagePart[];
  /** JSON Schema of the expected answer; adapters ask for JSON output. */
  schema: Record<string, unknown>;
  temperature?: number;
  maxOutputTokens?: number;
}

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  /** Reasoning tokens billed as output, when the provider reports them. */
  reasoningTokens: number;
}

export interface ModelResponse {
  /** Parsed JSON answer. */
  json: unknown;
  usage: ModelUsage;
  /** Rate-limit windows the provider reported with the answer. */
  limits?: LimitWindow[];
}

export interface ProviderEndpoint {
  kind: ProviderKind;
  apiKey: string;
  /** OpenAI-compatible providers only. */
  baseUrl?: string;
  model: string;
  /** Catalog preset, for provider-specific header meanings. */
  preset: string;
}

export class ModelCallError extends Error {
  status?: number;
  retryAfterMs?: number;
  usage?: ModelUsage;
  /** The provider refused the content (safety filters). */
  blocked?: boolean;
  /** A quota the provider said was exceeded. */
  quota?: QuotaHit;
  limits?: LimitWindow[];
  /** Not sent: the page's budget of extra calls was used up. */
  capped?: boolean;
  constructor(message: string, init: Partial<ModelCallError> = {}) {
    super(message);
    this.name = "ModelCallError";
    Object.assign(this, init);
  }
}

/**
 * Extra requests a page may still make while working around refusals
 * (smaller retries, split requests). Shared by reading and translation so
 * one stubborn page cannot burn a free daily quota.
 */
export interface CallBudget {
  remaining: number;
}

export const EXTRA_CALLS_PER_PAGE = 8;

export const createCallBudget = (limit = EXTRA_CALLS_PER_PAGE): CallBudget => ({ remaining: limit });

/**
 * A failure that a smaller or plainer request may get past: a refusal, an
 * unusable answer, a rejected request. Quota, rate limits, outages and
 * configuration problems (keys, model ids) are not: retrying in pieces would
 * only spend more calls on the same wall.
 */
export const isDegradable = (error: unknown) => {
  const failure = error as ModelCallError;
  if (!failure || failure.capped) return false;
  if (failure.blocked) return true;
  if (failure.quota || isRetryable(error)) return false;
  const message = error instanceof Error ? error.message : String(error);
  // Gemini reports a bad key as 400; setup problems fail the page as before.
  if (SETUP_PROBLEM.test(message)) return false;
  const status = failure.status;
  return status === undefined || status === 400 || status === 413 || status === 422;
};

const SETUP_PROBLEM =
  /api[_ -]?key|unauthori[sz]ed|authenticat|permission|is not configured|model[_ ]not[_ ]found|no such model|does not exist|not supported/i;

/** Rate limits, overload and transient server errors: worth another try. */
export const isRetryable = (error: unknown) => {
  // A daily quota does not come back within any sensible retry window.
  if ((error as ModelCallError)?.quota?.scope === "day") return false;
  const status = (error as ModelCallError)?.status;
  if (status === 408 || status === 409 || status === 429 || (status !== undefined && status >= 500)) {
    return true;
  }
  // Any other 4xx is the provider's final word (unknown model, bad request,
  // no access). Its text may still say "unavailable": OpenRouter answers 404
  // "This model is unavailable for free" for a retired free model.
  if (status !== undefined && status >= 400 && status < 500) return false;
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return /rate limit|too many requests|overloaded|unavailable|timeout|econnreset|fetch failed/.test(message);
};

/** Parses a JSON answer, tolerating markdown fences and leading prose. */
export const parseJsonAnswer = (text: string): unknown => {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const body = fenced ? fenced[1] : trimmed;
    const start = body.search(/[[{]/);
    const end = Math.max(body.lastIndexOf("}"), body.lastIndexOf("]"));
    if (start >= 0 && end > start) return JSON.parse(body.slice(start, end + 1));
    throw new Error("The model did not return JSON");
  }
};
