import { db } from "@/db";
import { images, pageJobs, series, users } from "@/db/schema";
import { isRetryable, ModelCallError } from "@/server/llm/types";
import {
  EnqueueResult,
  PageJobOptions,
  PageJobProvider,
  PageJobStage,
  PageJobSummary,
  QueueJobView,
  QueueSettings,
  QueueStateView,
  QueueView,
  TranslationSettings,
  UsageMetadata,
} from "@/types";
import { and, asc, desc, eq, inArray, lt, notInArray, SQL, sql } from "drizzle-orm";

/**
 * The page job queue: Postgres holds the queue, an in-process runner executes
 * it. Kept free of the translation pipeline so the queue logic can be run
 * against a database with a fake executor (scripts/dev/queue-test.ts).
 *
 * Per user: a pause switch and a concurrency (users.settings.queue), and an
 * in-memory cooldown while the model providers are busy. Jobs run in
 * created_at order (id breaks ties), which bulk enqueue makes page order.
 */

export type PageJobRow = typeof pageJobs.$inferSelect;

/** Job providers the runner executes. */
export const RUNNABLE_PROVIDERS = ["ai", "gemini", "migration"];

export const ACTIVE_STAGES: PageJobStage[] = ["queued", "detecting", "translating", "rendering"];
/** Claimed by a runner; someone must be heartbeating these. */
export const RUNNING_STAGES: PageJobStage[] = ["detecting", "translating", "rendering"];
const FINISHED_STAGES: PageJobStage[] = ["completed", "failed", "cancelled"];
export const isActiveStage = (stage: string) => (ACTIVE_STAGES as string[]).includes(stage);

export const DEFAULT_CONCURRENCY = 2;
export const MAX_CONCURRENCY = 4;

export const toPageJobSummary = (job: PageJobRow): PageJobSummary => ({
  id: job.id,
  imageId: job.imageId,
  seriesId: job.seriesId,
  provider: job.provider as PageJobProvider,
  stage: job.stage as PageJobStage,
  attempts: job.attempts,
  error: job.error || undefined,
  cost: job.cost ?? undefined,
  createdAt: job.createdAt.toISOString(),
  updatedAt: job.updatedAt.toISOString(),
  completedAt: job.completedAt?.toISOString(),
});

/** A failure that no amount of waiting fixes (missing page, AI settings). */
export class JobSetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JobSetupError";
  }
}

/**
 * The providers are busy or out of quota: the page itself is fine and the
 * queue should wait. Refusals, the page's call budget and setup problems are
 * the page's own failures.
 */
export const isAvailabilityFailure = (error: unknown) => {
  if (!error || error instanceof JobSetupError) return false;
  const failure = error as ModelCallError;
  if (failure.blocked || failure.capped) return false;
  return failure.quota?.scope === "day" || isRetryable(error);
};

const errorMessage = (error: unknown, fallback = "Translation failed") =>
  (error instanceof Error ? error.message : String(error || "")) || fallback;

// ---------------------------------------------------------------------------
// Lifecycle

export const isPageJobActive = async (jobId: string) => {
  const job = await db.query.pageJobs.findFirst({
    where: eq(pageJobs.id, jobId),
    columns: { stage: true },
  });
  return !!job && isActiveStage(job.stage);
};

export const completePageJob = async (
  jobId: string,
  result: { usage: UsageMetadata; cost: number },
) => {
  const now = new Date();
  const rows = await db
    .update(pageJobs)
    .set({ stage: "completed", usage: result.usage, cost: result.cost, error: null, updatedAt: now, completedAt: now })
    .where(and(eq(pageJobs.id, jobId), inArray(pageJobs.stage, ACTIVE_STAGES)))
    .returning({ id: pageJobs.id });
  return rows.length > 0;
};

/** Fails the matching active jobs and marks their pages failed. */
const failJobsWhere = async (where: SQL | undefined, error: string) => {
  const now = new Date();
  const failed = await db
    .update(pageJobs)
    .set({ stage: "failed", error: error.slice(0, 1000), updatedAt: now, completedAt: now })
    .where(and(inArray(pageJobs.stage, ACTIVE_STAGES), where))
    .returning();
  if (failed.length > 0) {
    await db
      .update(images)
      .set({ status: "error", updatedAt: now })
      .where(inArray(images.id, failed.map((job) => job.imageId)));
  }
  return failed;
};

export const failPageJob = async (jobId: string, error: string) =>
  (await failJobsWhere(eq(pageJobs.id, jobId), error))[0] || null;

/**
 * Pages whose job ended without a new render go back to what they were: a
 * page with a translation stays completed, the others become idle.
 */
export const restorePageStatuses = async (imageIds: string[]) => {
  if (imageIds.length === 0) return;
  await db
    .update(images)
    .set({
      status: sql`case when ${images.translatedKey} is not null then 'completed' else 'idle' end`,
      updatedAt: new Date(),
    })
    .where(inArray(images.id, [...new Set(imageIds)]));
};

/** Cancels an active job; a page keeps its previous translation if it had one. */
export const cancelPageJob = async (jobId: string, userId: string) => {
  const now = new Date();
  const [job] = await db
    .update(pageJobs)
    .set({ stage: "cancelled", error: "Cancelled by user", updatedAt: now, completedAt: now })
    .where(and(eq(pageJobs.id, jobId), eq(pageJobs.userId, userId), inArray(pageJobs.stage, ACTIVE_STAGES)))
    .returning();
  if (!job) return null;
  await restorePageStatuses([job.imageId]);
  return job;
};

/** Cancels every queued and running job of a user, or of one of their series. */
export const cancelQueuedJobs = async ({ userId, seriesId }: { userId: string; seriesId?: string }) => {
  const now = new Date();
  const cancelled = await db
    .update(pageJobs)
    .set({ stage: "cancelled", error: "Cancelled by user", updatedAt: now, completedAt: now })
    .where(
      and(
        eq(pageJobs.userId, userId),
        inArray(pageJobs.stage, ACTIVE_STAGES),
        seriesId ? eq(pageJobs.seriesId, seriesId) : undefined,
      ),
    )
    .returning({ imageId: pageJobs.imageId });
  await restorePageStatuses(cancelled.map((job) => job.imageId));
  return cancelled.length;
};

/** Atomic claim: of two runners that see the same queued job, one wins. */
export const claimQueuedJob = async (jobId: string) => {
  const [job] = await db
    .update(pageJobs)
    .set({ stage: "detecting", error: null, attempts: sql`${pageJobs.attempts} + 1`, updatedAt: new Date() })
    .where(and(eq(pageJobs.id, jobId), eq(pageJobs.stage, "queued")))
    .returning();
  return job || null;
};

const requeueCount = sql<number>`coalesce((${pageJobs.options}->>'requeues')::int, 0)`;

/**
 * Puts a claimed job back in the queue, counting the requeue in its options.
 * At the bound the page fails with `lastError` instead. `staleBefore` limits
 * it to jobs nobody heartbeated since then.
 */
const requeueOrFail = async (
  jobId: string,
  { notice, lastError, maxRequeues, staleBefore }: { notice: string; lastError: string; maxRequeues: number; staleBefore?: Date },
): Promise<"requeued" | "failed" | "gone"> => {
  const guard = and(
    eq(pageJobs.id, jobId),
    inArray(pageJobs.stage, RUNNING_STAGES),
    staleBefore ? lt(pageJobs.updatedAt, staleBefore) : undefined,
  );
  const requeued = await db
    .update(pageJobs)
    .set({
      stage: "queued",
      error: notice.slice(0, 1000),
      options: sql`jsonb_set(coalesce(${pageJobs.options}, '{}'::jsonb), '{requeues}', to_jsonb(${requeueCount} + 1))`,
      updatedAt: new Date(),
    })
    .where(and(guard, sql`${requeueCount} < ${maxRequeues}`))
    .returning({ id: pageJobs.id });
  if (requeued.length > 0) return "requeued";
  const failed = await failJobsWhere(guard, lastError);
  return failed.length > 0 ? "failed" : "gone";
};

// ---------------------------------------------------------------------------
// Queue settings (users.settings.queue)

export const clampConcurrency = (value: unknown) => {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 1) return DEFAULT_CONCURRENCY;
  return Math.min(MAX_CONCURRENCY, Math.round(number));
};

export const readQueueSettings = async (userId: string) => {
  const user = await db.query.users.findFirst({ where: eq(users.id, userId), columns: { settings: true } });
  const queue = ((user?.settings || {}) as Partial<TranslationSettings>).queue || {};
  return { paused: queue.paused === true, concurrency: clampConcurrency(queue.concurrency ?? DEFAULT_CONCURRENCY) };
};

/** Merges into settings.queue in one statement, so other settings are never overwritten. */
export const writeQueueSettings = async (userId: string, patch: QueueSettings) => {
  const clean: QueueSettings = {};
  if (patch.paused !== undefined) clean.paused = patch.paused;
  if (patch.concurrency !== undefined) clean.concurrency = clampConcurrency(patch.concurrency);
  await db
    .update(users)
    .set({
      settings: sql`jsonb_set(coalesce(${users.settings}, '{}'::jsonb), '{queue}', coalesce(${users.settings}->'queue', '{}'::jsonb) || ${JSON.stringify(clean)}::jsonb)`,
    })
    .where(eq(users.id, userId));
};

// ---------------------------------------------------------------------------
// Bulk enqueue

/**
 * Queues pages of a series in one transaction: the explicit `imageIds`
 * (translated pages included), or every page that is not completed. Pages
 * with an active job are skipped, so calling it twice queues nothing twice.
 * Jobs get strictly increasing created_at values in page order, after
 * anything already waiting, because the runner executes by created_at and
 * each page uses the pages before it as story context.
 */
export const enqueuePages = async ({
  userId,
  seriesId,
  imageIds,
  options,
  provider = "ai",
}: {
  userId: string;
  seriesId: string;
  imageIds?: string[];
  options?: PageJobOptions;
  provider?: PageJobProvider;
}): Promise<EnqueueResult | null> =>
  db.transaction(async (tx) => {
    // Two requests for the same series (double click, two tabs) run one
    // after the other, so the second sees the first one's jobs.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`enqueue:${seriesId}`}))`);
    const owned = await tx.query.series.findFirst({
      where: and(eq(series.id, seriesId), eq(series.userId, userId)),
      columns: { id: true },
    });
    if (!owned) return null;
    const pages = await tx
      .select({ id: images.id, status: images.status })
      .from(images)
      .where(eq(images.seriesId, seriesId))
      .orderBy(asc(images.sequenceNumber), asc(images.createdAt), asc(images.id));
    const active = await tx
      .select({ imageId: pageJobs.imageId })
      .from(pageJobs)
      .where(and(eq(pageJobs.seriesId, seriesId), inArray(pageJobs.stage, ACTIVE_STAGES)));
    const busy = new Set(active.map((row) => row.imageId));
    const wanted = imageIds ? new Set(imageIds) : null;

    const picked: string[] = [];
    let alreadyActive = 0;
    let alreadyDone = 0;
    for (const page of pages) {
      if (wanted && !wanted.has(page.id)) continue;
      if (busy.has(page.id)) alreadyActive += 1;
      else if (!wanted && page.status === "completed") alreadyDone += 1;
      else picked.push(page.id);
    }
    if (picked.length === 0) return { queued: 0, alreadyActive, alreadyDone };

    // Database time, like the default of single jobs, so both kinds sort
    // together whatever the server's time zone. The subquery sees the
    // table as it was before this insert: every row gets the same base.
    const base = sql`greatest(now()::timestamp, coalesce((select max(${pageJobs.createdAt}) + interval '1 millisecond' from ${pageJobs} where ${pageJobs.userId} = ${userId} and ${pageJobs.stage} = 'queued'), now()::timestamp))`;
    const now = new Date();
    await tx.insert(pageJobs).values(
      picked.map((imageId, index) => ({
        userId,
        seriesId,
        imageId,
        provider,
        requestedPipeline: provider,
        options: options && Object.keys(options).length ? options : undefined,
        stage: "queued",
        createdAt: sql`${base} + ${index} * interval '1 millisecond'`,
        updatedAt: now,
      })),
    );
    await tx.update(images).set({ status: "processing", updatedAt: now }).where(inArray(images.id, picked));
    return { queued: picked.length, alreadyActive, alreadyDone };
  });

// ---------------------------------------------------------------------------
// Runner

export interface JobResult {
  usage: UsageMetadata;
  cost: number;
}

/**
 * Does the work of one claimed job and returns its usage. Throws on failure;
 * the runner decides whether the page fails or the job waits in the queue.
 */
export type JobExecutor = (job: PageJobRow) => Promise<JobResult>;

export interface RunnerTiming {
  /** First cooldown after an availability failure; doubles per consecutive one. */
  cooldownBaseMs: number;
  cooldownMaxMs: number;
  /** A daily quota reset further away than this is not waited for in one go. */
  quotaWaitMaxMs: number;
  /** A claimed job nobody touched for this long is put back in the queue. */
  heartbeatStaleMs: number;
  /** Requeues (busy models, restarts) before the page fails. */
  maxRequeues: number;
  /** Jobs this process runs at once, across users. */
  processLimit: number;
}

export const DEFAULT_TIMING: RunnerTiming = {
  cooldownBaseMs: 2 * 60_000,
  cooldownMaxMs: 15 * 60_000,
  quotaWaitMaxMs: 24 * 60 * 60_000,
  heartbeatStaleMs: 90_000,
  maxRequeues: 5,
  processLimit: 8,
};

interface Cooldown {
  until: number;
  reason: string;
  /** Consecutive availability failures; any success resets it. */
  streak: number;
  timer?: NodeJS.Timeout;
}

/** What one process knows; lost on restart (the cooldown is re-learned). */
export interface RunnerState {
  /** jobId → userId of the jobs this process executes. */
  running: Map<string, string>;
  pumping: boolean;
  repump: boolean;
  cooldowns: Map<string, Cooldown>;
  timer: NodeJS.Timeout | null;
}

export const createRunnerState = (): RunnerState => ({
  running: new Map(),
  pumping: false,
  repump: false,
  cooldowns: new Map(),
  timer: null,
});

export interface JobRunner {
  state: RunnerState;
  timing: RunnerTiming;
  /** Starts queued jobs up to each user's concurrency. Safe to call often. */
  pump(): Promise<void>;
  /** Touches updated_at of the jobs this process runs. */
  heartbeat(): Promise<void>;
  /** Requeues orphaned jobs; cancels jobs of retired providers. */
  sweep(): Promise<void>;
  /** Scheduler tick: heartbeat, sweep, pump. */
  tick(): Promise<void>;
  cooldownOf(userId: string): { until: Date; reason: string } | null;
  clearCooldown(userId: string): void;
  /** Starts nothing more and drops cooldown timers (tests, shutdown). */
  stop(): void;
}

const formatWait = (ms: number) => {
  const minutes = Math.round(ms / 60_000);
  if (minutes >= 90) return `${Math.round(minutes / 60)} h`;
  if (minutes >= 1) return `${minutes} min`;
  return `${Math.max(1, Math.round(ms / 1000))} s`;
};

export const createJobRunner = ({
  executor,
  timing: overrides = {},
  state = createRunnerState(),
}: {
  executor: JobExecutor;
  timing?: Partial<RunnerTiming>;
  state?: RunnerState;
}): JobRunner => {
  const timing: RunnerTiming = { ...DEFAULT_TIMING, ...overrides };

  const activeCooldown = (userId: string) => {
    const cooldown = state.cooldowns.get(userId);
    return cooldown && cooldown.until > Date.now() ? cooldown : null;
  };

  const startCooldown = (userId: string, error: unknown) => {
    const previous = state.cooldowns.get(userId);
    if (previous?.timer) clearTimeout(previous.timer);
    const streak = (previous?.streak || 0) + 1;
    const failure = error as ModelCallError;
    const now = Date.now();
    let until = now + Math.min(timing.cooldownMaxMs, timing.cooldownBaseMs * 2 ** (streak - 1));
    let reason = `The models are busy: ${errorMessage(error).slice(0, 160)}`;
    if (failure.quota?.scope === "day") {
      const resetAt = failure.quota.resetAt ? Date.parse(failure.quota.resetAt) : NaN;
      // A daily quota comes back at its reset, not after a short pause.
      until = Number.isFinite(resetAt) && resetAt > now
        ? Math.min(resetAt, now + timing.quotaWaitMaxMs)
        : Math.max(until, now + timing.cooldownMaxMs);
      reason = `The daily quota is used up: ${errorMessage(error).slice(0, 160)}`;
    }
    // Never end an earlier, longer wait early (two jobs failing together).
    until = Math.max(until, previous?.until || 0);
    const timer = setTimeout(() => void pump(), until - now + 50);
    timer.unref?.();
    state.cooldowns.set(userId, { until, reason, streak, timer });
    return until - now;
  };

  /** A success resets the backoff; a wait already running is kept. */
  const noteSuccess = (userId: string) => {
    const cooldown = state.cooldowns.get(userId);
    if (!cooldown) return;
    if (cooldown.until > Date.now()) cooldown.streak = 0;
    else state.cooldowns.delete(userId);
  };

  const clearCooldown = (userId: string) => {
    const cooldown = state.cooldowns.get(userId);
    if (cooldown?.timer) clearTimeout(cooldown.timer);
    state.cooldowns.delete(userId);
  };

  const runJob = async (job: PageJobRow) => {
    try {
      const result = await executor(job);
      if (await completePageJob(job.id, result)) noteSuccess(job.userId);
    } catch (error) {
      // Cancelled or replaced meanwhile: whatever failed no longer matters.
      if ((error as Error)?.name === "PipelineCancelledError" || !(await isPageJobActive(job.id))) return;
      const message = errorMessage(error);
      if (!isAvailabilityFailure(error)) {
        await failPageJob(job.id, message);
        return;
      }
      const wait = startCooldown(job.userId, error);
      const outcome = await requeueOrFail(job.id, {
        notice: `Waiting for the models, retrying in about ${formatWait(wait)}: ${message.slice(0, 200)}`,
        lastError: message,
        maxRequeues: timing.maxRequeues,
      });
      if (outcome === "failed") console.warn("Page job failed after requeues", job.id, message);
    }
  };

  const start = (job: PageJobRow) => {
    state.running.set(job.id, job.userId);
    void runJob(job)
      .catch(async (error) => {
        console.error("Page job runner crashed", job.id, error);
        await failPageJob(job.id, errorMessage(error)).catch(() => null);
      })
      .finally(() => {
        state.running.delete(job.id);
        void pump();
      });
  };

  const pumpOnce = async () => {
    if (state.running.size >= timing.processLimit) return;
    const runningIds = [...state.running.keys()];
    const notMine = runningIds.length ? notInArray(pageJobs.id, runningIds) : undefined;
    const waiting = await db
      .selectDistinct({ userId: pageJobs.userId })
      .from(pageJobs)
      .where(and(eq(pageJobs.stage, "queued"), inArray(pageJobs.provider, RUNNABLE_PROVIDERS)));
    for (const { userId } of waiting) {
      if (activeCooldown(userId)) continue;
      const queue = await readQueueSettings(userId);
      if (queue.paused) continue;
      // Running anywhere: this process's jobs plus claimed rows of another
      // process (overlap during a deploy) or not yet swept orphans.
      const [elsewhere] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(pageJobs)
        .where(
          and(
            eq(pageJobs.userId, userId),
            inArray(pageJobs.stage, RUNNING_STAGES),
            inArray(pageJobs.provider, RUNNABLE_PROVIDERS),
            notMine,
          ),
        );
      const mine = [...state.running.values()].filter((owner) => owner === userId).length;
      const slots = Math.min(
        queue.concurrency - mine - (elsewhere?.count || 0),
        timing.processLimit - state.running.size,
      );
      if (slots <= 0) continue;
      const next = await db
        .select({ id: pageJobs.id })
        .from(pageJobs)
        .where(
          and(
            eq(pageJobs.userId, userId),
            eq(pageJobs.stage, "queued"),
            inArray(pageJobs.provider, RUNNABLE_PROVIDERS),
            notMine,
          ),
        )
        .orderBy(asc(pageJobs.createdAt), asc(pageJobs.id))
        .limit(slots);
      for (const row of next) {
        const job = await claimQueuedJob(row.id);
        // Another process claimed it first; the next pump looks again.
        if (job) start(job);
        else state.repump = true;
      }
    }
  };

  let stopped = false;

  const pump = async () => {
    if (stopped) return;
    if (state.pumping) {
      state.repump = true;
      return;
    }
    state.pumping = true;
    try {
      let rounds = 0;
      do {
        state.repump = false;
        await pumpOnce();
        rounds += 1;
      } while (state.repump && rounds < 20);
    } catch (error) {
      console.error("Page job pump failed", error);
    } finally {
      state.pumping = false;
    }
  };

  const heartbeat = async () => {
    const ids = [...state.running.keys()];
    if (ids.length === 0) return;
    await db
      .update(pageJobs)
      .set({ updatedAt: new Date() })
      .where(and(inArray(pageJobs.id, ids), inArray(pageJobs.stage, RUNNING_STAGES)));
  };

  const sweep = async () => {
    const retired = await db
      .update(pageJobs)
      .set({
        stage: "cancelled",
        error: "This translation path was removed. Translate the page again.",
        updatedAt: new Date(),
        completedAt: new Date(),
      })
      .where(and(notInArray(pageJobs.provider, RUNNABLE_PROVIDERS), inArray(pageJobs.stage, ACTIVE_STAGES)))
      .returning({ imageId: pageJobs.imageId });
    await restorePageStatuses(retired.map((job) => job.imageId));

    // Claimed but nobody heartbeats it: the process that ran it is gone
    // (restart, deploy, crash). The page's saved reading makes a rerun cheap.
    const cutoff = new Date(Date.now() - timing.heartbeatStaleMs);
    const runningIds = [...state.running.keys()];
    const orphans = await db
      .select({ id: pageJobs.id })
      .from(pageJobs)
      .where(
        and(
          inArray(pageJobs.provider, RUNNABLE_PROVIDERS),
          inArray(pageJobs.stage, RUNNING_STAGES),
          lt(pageJobs.updatedAt, cutoff),
          runningIds.length ? notInArray(pageJobs.id, runningIds) : undefined,
        ),
      );
    for (const orphan of orphans) {
      await requeueOrFail(orphan.id, {
        notice: "Interrupted by a server restart; queued again.",
        lastError: "The job was interrupted by server restarts too many times. Try again.",
        maxRequeues: timing.maxRequeues,
        staleBefore: cutoff,
      });
    }
  };

  return {
    state,
    timing,
    pump,
    heartbeat,
    sweep,
    tick: async () => {
      await heartbeat();
      await sweep();
      await pump();
    },
    cooldownOf: (userId) => {
      const cooldown = activeCooldown(userId);
      return cooldown ? { until: new Date(cooldown.until), reason: cooldown.reason } : null;
    },
    clearCooldown,
    stop: () => {
      stopped = true;
      for (const userId of [...state.cooldowns.keys()]) clearCooldown(userId);
    },
  };
};

// ---------------------------------------------------------------------------
// Queue view

const RECENT_LIMIT = 20;
const ACTIVE_LIMIT = 2000;

const jobViewColumns = {
  job: pageJobs,
  seriesName: series.name,
  fileName: images.fileName,
  pageNumber: images.sequenceNumber,
};

const toJobView = (row: { job: PageJobRow; seriesName: string; fileName: string; pageNumber: number | null }): QueueJobView => ({
  ...toPageJobSummary(row.job),
  seriesName: row.seriesName,
  fileName: row.fileName,
  pageNumber: row.pageNumber ?? 0,
});

export const getQueueState = async (userId: string, runner: JobRunner): Promise<QueueStateView> => {
  const settings = await readQueueSettings(userId);
  const cooldown = runner.cooldownOf(userId);
  return {
    ...settings,
    cooldown: cooldown ? { until: cooldown.until.toISOString(), reason: cooldown.reason } : undefined,
  };
};

/** The user's whole queue across series: running, waiting in order, recently finished. */
export const getQueueView = async (userId: string, runner: JobRunner): Promise<QueueView> => {
  const [state, active, finished] = await Promise.all([
    getQueueState(userId, runner),
    db
      .select(jobViewColumns)
      .from(pageJobs)
      .innerJoin(images, eq(images.id, pageJobs.imageId))
      .innerJoin(series, eq(series.id, pageJobs.seriesId))
      .where(and(eq(pageJobs.userId, userId), inArray(pageJobs.stage, ACTIVE_STAGES)))
      .orderBy(asc(pageJobs.createdAt), asc(pageJobs.id))
      .limit(ACTIVE_LIMIT),
    db
      .select(jobViewColumns)
      .from(pageJobs)
      .innerJoin(images, eq(images.id, pageJobs.imageId))
      .innerJoin(series, eq(series.id, pageJobs.seriesId))
      .where(and(eq(pageJobs.userId, userId), inArray(pageJobs.stage, FINISHED_STAGES)))
      .orderBy(desc(pageJobs.updatedAt))
      .limit(RECENT_LIMIT),
  ]);
  const running = active.filter((row) => row.job.stage !== "queued").map(toJobView);
  const queued = active
    .filter((row) => row.job.stage === "queued")
    .map((row, index) => ({ ...toJobView(row), position: index + 1 }));
  return { state, running, queued, recent: finished.map(toJobView) };
};
