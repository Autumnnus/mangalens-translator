import { AsyncLocalStorage } from "node:async_hooks";
import { catalogModel, presetById } from "@/lib/aiCatalog";
import { AiCallStatus, AiStage, CallLimits, keyHint } from "@/lib/aiUsage";
import { AiModelChoice, AiProviderConfig, AiSettings, UsageBreakdown } from "@/types";
import { callGemini } from "./gemini";
import { callOpenAiCompatible } from "./openai";
import { providerBaseUrl, providerKeys } from "./settings";
import { CallBudget, isRetryable, ModelCallError, ModelRequest, ModelUsage } from "./types";

/**
 * Runs one model call for a pipeline stage: picks the provider, rotates its
 * keys past rate limits, retries transient failures with backoff and falls
 * back to a second model when one is configured. Every attempt's usage is
 * recorded, including failed ones, because providers bill them.
 *
 * A key whose daily quota is used up is parked until the provider's reset
 * instead of being retried, so a page moves to the fallback model at once.
 */

const globalState = globalThis as unknown as {
  __modelCallState?: {
    cooldowns: Map<string, number>;
    exhausted: Map<string, number>;
    /** Keys a provider rejected as invalid, with the time they may be tried again. */
    rejected?: Map<string, number>;
    /** Models that kept answering "busy", skipped until the given time. */
    down?: Map<string, { until: number; streak: number }>;
  };
};
const state: NonNullable<typeof globalState.__modelCallState> =
  globalState.__modelCallState ||
  (globalState.__modelCallState = { cooldowns: new Map(), exhausted: new Map() });
const rejectedKeys = state.rejected || (state.rejected = new Map<string, number>());
const downModels = state.down || (state.down = new Map<string, { until: number; streak: number }>());

/**
 * A model that used up all its tries on "busy" answers is skipped for a
 * while, so a long queue does not spend half a minute per page finding out
 * again (a rate-limited free fallback did exactly that, 1263 times in five
 * hours). Rate limits: 2 minutes, doubling up to 30. Overload (503) comes
 * and goes within seconds on a model that otherwise works, so it only costs
 * 45 seconds, up to 5 minutes. One success clears either.
 */
const DOWN = {
  limited: { base: 2 * 60_000, max: 30 * 60_000 },
  overloaded: { base: 45_000, max: 5 * 60_000 },
};
const markDown = (id: string, kind: keyof typeof DOWN) => {
  const streak = (downModels.get(id)?.streak || 0) + 1;
  downModels.set(id, { until: Date.now() + Math.min(DOWN[kind].max, DOWN[kind].base * 2 ** (streak - 1)), streak });
};

/** A rejected key is skipped this long; the user may have fixed it in the provider's console meanwhile. */
const REJECTED_KEY_MS = 6 * 3_600_000;

/** The provider says this key itself is wrong (revoked, mistyped), not the request. */
const isRejectedKey = (failure: ModelCallError) =>
  (failure.status === 400 || failure.status === 401 || failure.status === 403) &&
  /API_KEY_INVALID|api key not valid|invalid api key|incorrect api key|invalid_api_key|no auth credentials found|invalid authentication/i.test(
    failure.message,
  );
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** One finished attempt, reported to whoever is tracking calls (the usage ledger). */
export interface ModelCallEvent {
  stage: AiStage;
  providerId: string;
  providerName: string;
  preset: string;
  freeTier: boolean;
  model: string;
  keyHint: string;
  status: AiCallStatus;
  error?: string;
  usage: ModelUsage;
  /** Charged estimate: zero on free-tier providers. */
  costUsd: number;
  /** List price of the same call. */
  listCostUsd: number;
  durationMs: number;
  limits?: CallLimits;
}

export type ModelCallObserver = (event: ModelCallEvent) => void;

const tracking = new AsyncLocalStorage<ModelCallObserver>();

/** Reports every model call made inside `fn` to `observer`. */
export const trackModelCalls = <T>(observer: ModelCallObserver, fn: () => Promise<T>) => tracking.run(observer, fn);

const gate = new AsyncLocalStorage<() => Promise<boolean> | boolean>();

/**
 * Model calls made inside `fn` stop before their next request once
 * `shouldContinue` answers false (a cancelled job). Without it a cancelled
 * page kept retrying for minutes, next to the job that replaced it.
 */
export const withCallGate = <T>(shouldContinue: () => Promise<boolean> | boolean, fn: () => Promise<T>) =>
  gate.run(shouldContinue, fn);

/** The model is out of capacity (503 "high demand", 529 overloaded): every key meets the same wall. */
const isOverloaded = (failure: ModelCallError) =>
  failure.status === 503 ||
  failure.status === 529 ||
  ((failure.status === undefined || failure.status >= 500) && /high demand|overloaded|UNAVAILABLE/i.test(failure.message));

/** Tries per call against an overloaded model before the fallbacks take over. */
const OVERLOAD_TRIES = 2;

/** Reports a call made outside `callModel` (machine translation) to the current observer. */
export const reportModelCall = (event: ModelCallEvent) => tracking.getStore()?.(event);

export const listCost = (choice: AiModelChoice, usage: ModelUsage) => {
  const known = catalogModel(choice.model);
  const input = choice.inputPer1M ?? known?.inputPer1M ?? 0;
  const output = choice.outputPer1M ?? known?.outputPer1M ?? 0;
  return (usage.inputTokens * input + (usage.outputTokens + usage.reasoningTokens) * output) / 1_000_000;
};

/** What a call is charged: nothing on a free-tier provider. */
export const usageCost = (choice: AiModelChoice, usage: ModelUsage, provider?: AiProviderConfig) =>
  provider?.freeTier ? 0 : listCost(choice, usage);

const toBreakdown = (
  choice: AiModelChoice,
  provider: AiProviderConfig,
  usage: ModelUsage,
): UsageBreakdown => ({
  model: choice.model,
  provider: provider.name,
  billingMode: "standard",
  promptTokenCount: usage.inputTokens,
  candidatesTokenCount: usage.outputTokens,
  thoughtsTokenCount: usage.reasoningTokens,
  totalTokenCount: usage.inputTokens + usage.outputTokens + usage.reasoningTokens,
  costUsd: usageCost(choice, usage, provider),
});

const statusOf = (error: unknown): AiCallStatus => {
  const failure = error as ModelCallError;
  if (failure?.blocked) return "blocked";
  if (failure?.quota?.scope === "day") return "quota_exhausted";
  if (failure?.status === 429 || failure?.quota) return "rate_limited";
  return "error";
};

const NO_USAGE: ModelUsage = { inputTokens: 0, outputTokens: 0, reasoningTokens: 0 };

const timeOfDay = (iso: number) =>
  new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZoneName: "short" });

const callOnce = async (
  ai: AiSettings,
  choice: AiModelChoice,
  stage: AiStage,
  request: ModelRequest,
  usage: UsageBreakdown[],
  budget?: CallBudget,
) => {
  const provider = ai.providers.find((entry) => entry.id === choice.providerId);
  if (!provider) throw new ModelCallError(`Provider ${choice.providerId} is not configured`);
  const keys = providerKeys(provider);
  if (keys.length === 0) throw new ModelCallError(`${provider.name} has no API key`);
  const observe = tracking.getStore();
  const slot = (key: string) => `${key}:${choice.model}`;
  // OpenRouter-style accounts share one daily pool across their free models.
  const sharedPool = !!presetById(provider.preset)?.sharedDailyLimit;
  const parkedUntil = (key: string) =>
    Math.max(state.exhausted.get(slot(key)) || 0, sharedPool ? state.exhausted.get(`${key}:*`) || 0 : 0);

  const downId = `${choice.providerId}:${choice.model}`;
  const down = downModels.get(downId);
  if (down && down.until > Date.now()) {
    // No request is sent; 429 lets the caller move on to the next model.
    throw new ModelCallError(`${choice.model} is skipped until ${timeOfDay(down.until)}: it kept answering "busy"`, {
      status: 429,
    });
  }

  const maxRounds = 4;
  let lastError: unknown = null;
  let overloads = 0;
  const open = gate.getStore();
  for (let round = 0; round < maxRounds; round += 1) {
    if (open && !(await open())) {
      throw new ModelCallError("Cancelled", { capped: true });
    }
    const now = Date.now();
    const valid = keys.filter((key) => (rejectedKeys.get(key) || 0) <= now);
    if (valid.length === 0) {
      throw new ModelCallError(
        `${provider.name}: ${keys.length > 1 ? `all ${keys.length} API keys were` : "the API key was"} rejected as invalid (${keys.map(keyHint).join(", ")}). Replace ${keys.length > 1 ? "them" : "it"} in Settings.`,
        { status: 401 },
      );
    }
    const usable = valid.filter((key) => parkedUntil(key) <= now);
    if (usable.length === 0) {
      const resetsAt = Math.min(...valid.map((key) => parkedUntil(key) || now));
      throw new ModelCallError(
        `${provider.name}: the daily quota of ${choice.model} is used up${keys.length > 1 ? " on every key" : ""}; it resets around ${timeOfDay(resetsAt)}.`,
        { status: 429, quota: { scope: "day", resetAt: new Date(resetsAt).toISOString() } },
      );
    }
    const ordered = [...usable].sort(
      (a, b) => (state.cooldowns.get(slot(a)) || 0) - (state.cooldowns.get(slot(b)) || 0),
    );
    const key = ordered[0];
    // Every request of a budgeted call counts, retries and fallbacks included.
    if (budget) {
      if (budget.remaining <= 0) {
        throw new ModelCallError("Skipped: this page used up its extra calls for working around refusals", {
          capped: true,
        });
      }
      budget.remaining -= 1;
    }
    const readyAt = state.cooldowns.get(slot(key)) || 0;
    if (readyAt > now) await sleep(Math.min(60_000, readyAt - now));
    const started = Date.now();
    const report = (status: AiCallStatus, callUsage: ModelUsage, limits?: CallLimits, error?: string) =>
      observe?.({
        stage,
        providerId: provider.id,
        providerName: provider.name,
        preset: provider.preset,
        freeTier: provider.freeTier === true,
        model: choice.model,
        keyHint: keyHint(key),
        status,
        error,
        usage: callUsage,
        costUsd: usageCost(choice, callUsage, provider),
        listCostUsd: listCost(choice, callUsage),
        durationMs: Date.now() - started,
        limits,
      });
    try {
      const endpoint = {
        kind: provider.kind,
        apiKey: key,
        baseUrl: providerBaseUrl(provider),
        model: choice.model,
        preset: provider.preset,
      };
      const result =
        provider.kind === "gemini" ? await callGemini(endpoint, request) : await callOpenAiCompatible(endpoint, request);
      usage.push(toBreakdown(choice, provider, result.usage));
      report("ok", result.usage, result.limits?.length ? { windows: result.limits } : undefined);
      state.cooldowns.delete(slot(key));
      downModels.delete(downId);
      return result.json;
    } catch (error) {
      lastError = error;
      const failure = error as ModelCallError;
      if (failure.usage) usage.push(toBreakdown(choice, provider, failure.usage));
      report(
        statusOf(error),
        failure.usage || NO_USAGE,
        failure.quota || failure.limits?.length ? { quota: failure.quota, windows: failure.limits } : undefined,
        (error instanceof Error ? error.message : String(error)).slice(0, 500),
      );
      if (failure.quota?.scope === "day") {
        // Park this key for the model until the provider's reset and try the next one.
        const until = Date.parse(failure.quota.resetAt || "") || Date.now() + 3_600_000;
        const parkedSlot = sharedPool && /free-models-per-day/i.test(failure.message) ? `${key}:*` : slot(key);
        state.exhausted.set(parkedSlot, Math.max(until, Date.now() + 60_000));
        round -= 1; // switching keys is not a retry
        continue;
      }
      if (isRejectedKey(failure)) {
        // One bad key must not fail a call the other keys can answer; it is
        // skipped for a while and stays visible in the usage ledger.
        rejectedKeys.set(key, Date.now() + REJECTED_KEY_MS);
        round -= 1; // switching keys is not a retry
        continue;
      }
      if (isOverloaded(failure)) {
        // Rotating keys does not help against a model without capacity:
        // one more try after a short wait, then the fallbacks.
        overloads += 1;
        if (overloads >= OVERLOAD_TRIES) {
          markDown(downId, "overloaded");
          throw error;
        }
        const pause = Date.now() + Math.min(20_000, failure.retryAfterMs || 6_000);
        for (const other of valid) state.cooldowns.set(slot(other), pause);
        continue;
      }
      if (!isRetryable(error)) throw error;
      const wait = failure.retryAfterMs || 4_000 * 2 ** round;
      state.cooldowns.set(slot(key), Date.now() + Math.min(60_000, wait));
    }
  }
  // Every round ended on a rate limit or an outage.
  markDown(downId, "limited");
  throw lastError;
};

const STAGE_LABEL: Record<AiStage, string> = { reading: "Reading", translation: "Translation" };
const STAGE_PREFIX = /^(Reading|Translation): /;

/** Refusals name the stage, so the page card says whether the image or the text was refused. */
const labelStage = (error: unknown, stage: AiStage) => {
  if (error instanceof ModelCallError && error.blocked && !STAGE_PREFIX.test(error.message)) {
    error.message = `${STAGE_LABEL[stage]}: ${error.message}`;
  }
};

export const callModel = async ({
  ai,
  choice,
  fallback,
  stage,
  request,
  usage,
  budget,
}: {
  ai: AiSettings;
  choice: AiModelChoice;
  fallback?: AiModelChoice;
  stage: AiStage;
  request: ModelRequest;
  usage: UsageBreakdown[];
  /** Extra calls (refusal workarounds) draw every request from this budget. */
  budget?: CallBudget;
}): Promise<{ json: unknown; model: string; fallbackUsed: boolean }> => {
  try {
    return { json: await callOnce(ai, choice, stage, request, usage, budget), model: choice.model, fallbackUsed: false };
  } catch (error) {
    labelStage(error, stage);
    const failure = error as ModelCallError;
    if (failure.capped) throw error;
    const sameModel = fallback?.model === choice.model && fallback?.providerId === choice.providerId;
    const text = (value: unknown) => (value instanceof Error ? value.message : String(value));
    let last = failure;
    let message = text(error);
    // A refusal is where a second model helps most: providers filter adult
    // content very differently.
    if (fallback && !sameModel) {
      try {
        return { json: await callOnce(ai, fallback, stage, request, usage, budget), model: fallback.model, fallbackUsed: true };
      } catch (fallbackError) {
        last = fallbackError as ModelCallError;
        message = `${message} Fallback ${fallback.model} also failed: ${text(fallbackError)}`;
      }
    }
    // The chosen model is down (overloaded, rate limited, out of quota), not
    // refusing: its cheaper siblings at the same provider have their own
    // capacity and quota, so the page can still finish.
    if (!last.capped && isUnavailable(failure)) {
      for (const sibling of siblingChoices(ai, choice, stage, fallback)) {
        try {
          return { json: await callOnce(ai, sibling, stage, request, usage, budget), model: sibling.model, fallbackUsed: true };
        } catch (siblingError) {
          last = siblingError as ModelCallError;
          message = `${message} ${sibling.model} also failed: ${text(siblingError)}`;
          if (last.capped) break;
        }
      }
    }
    if (last === failure) throw error;
    throw new ModelCallError(message, {
      status: last.status,
      retryAfterMs: last.retryAfterMs,
      // Only give up for the day when every model tried is out of quota.
      quota: failure.quota?.scope === "day" && last.quota?.scope === "day" ? last.quota : undefined,
      // Either refusal counts: the content was refused somewhere, and the
      // pipeline works around refusals instead of failing the page.
      blocked: failure.blocked || last.blocked,
      capped: last.capped,
    });
  }
};

/** Down rather than unwilling: worth trying another model of the same provider. */
const isUnavailable = (failure: ModelCallError) => !failure.blocked && (!!failure.quota || isRetryable(failure));

const SIBLING_LIMIT = 2;

/**
 * Other catalog models of the chosen model's provider that can do the stage
 * and cost no more than it, dearest first (closest in quality). Unpriced and
 * hand-typed models have no siblings: nothing is known about them.
 */
export const siblingChoices = (
  ai: AiSettings,
  choice: AiModelChoice,
  stage: AiStage,
  fallback?: AiModelChoice,
): AiModelChoice[] => {
  const provider = ai.providers.find((entry) => entry.id === choice.providerId);
  const preset = provider && presetById(provider.preset);
  const own = preset?.models.find((model) => model.id === choice.model);
  if (!preset || !own || own.inputPer1M === undefined || own.outputPer1M === undefined) return [];
  return preset.models
    .filter((model) => model.id !== choice.model)
    .filter((model) => !(fallback?.providerId === choice.providerId && fallback.model === model.id))
    .filter((model) => stage !== "reading" || model.vision)
    .filter(
      (model) =>
        model.inputPer1M !== undefined &&
        model.outputPer1M !== undefined &&
        model.inputPer1M <= own.inputPer1M! &&
        model.outputPer1M <= own.outputPer1M!,
    )
    .sort((a, b) => b.inputPer1M! - a.inputPer1M! || b.outputPer1M! - a.outputPer1M!)
    .slice(0, SIBLING_LIMIT)
    .map((model) => ({ providerId: choice.providerId, model: model.id }));
};
