import { db } from "@/db";
import { images, pageJobs, series, users } from "@/db/schema";
import { trackModelCalls, withCallGate } from "@/server/llm/run";
import { aiSettingsProblem } from "@/server/llm/settings";
import { combineUsage } from "@/server/llm/usage";
import { getOwnedImage } from "@/server/pages/layoutService";
import { ledgerRecorder } from "@/server/usage/ledger";
import { PipelineHooks, resolvePageSettings, translatePage } from "@/server/pipeline/translatePage";
import { PageJobOptions, PageJobProvider, PageJobStage, TranslationSettings } from "@/types";
import { and, desc, eq, gt, inArray, or } from "drizzle-orm";
import {
  ACTIVE_STAGES,
  createJobRunner,
  createRunnerState,
  isPageJobActive,
  JobExecutor,
  JobRunner,
  JobSetupError,
  PageJobRow,
  RunnerState,
} from "./queue";

/**
 * The single job model behind every translation. The UI creates page jobs
 * and polls this table; the queue runner (./queue) executes them in process,
 * so a queued chapter keeps going after the tab is closed.
 *
 * Providers "ai" (current), "migration" (free legacy re-typeset) are run.
 * "gemini" rows from before the provider-neutral pipeline run the same way;
 * "gemini_batch" and "local_ocr" rows are history only.
 */

export {
  ACTIVE_STAGES,
  cancelPageJob,
  completePageJob,
  failPageJob,
  isActiveStage,
  isPageJobActive,
  toPageJobSummary,
} from "./queue";
export type { PageJobRow } from "./queue";

const RECENT_MS = 10 * 60 * 1000;

// ---------------------------------------------------------------------------
// Lifecycle

export const createPageJob = async ({
  userId,
  seriesId,
  imageId,
  provider,
  requestedPipeline,
  providerRef,
  options,
  stage = "queued",
}: {
  userId: string;
  seriesId: string;
  imageId: string;
  provider: PageJobProvider;
  requestedPipeline: string;
  providerRef?: string;
  options?: PageJobOptions;
  stage?: PageJobStage;
}): Promise<PageJobRow> => {
  const now = new Date();
  return db.transaction(async (tx) => {
    // One active job per page: a new request supersedes the old one.
    await tx
      .update(pageJobs)
      .set({ stage: "cancelled", error: "Replaced by a newer job", updatedAt: now, completedAt: now })
      .where(and(eq(pageJobs.imageId, imageId), inArray(pageJobs.stage, ACTIVE_STAGES)));
    const [job] = await tx
      .insert(pageJobs)
      .values({ userId, seriesId, imageId, provider, requestedPipeline, providerRef, options, stage })
      .returning();
    await tx
      .update(images)
      .set({ status: "processing", updatedAt: now })
      .where(eq(images.id, imageId));
    return job;
  });
};

export const findActivePageJob = async (imageId: string) =>
  db.query.pageJobs.findFirst({
    where: and(eq(pageJobs.imageId, imageId), inArray(pageJobs.stage, ACTIVE_STAGES)),
    orderBy: desc(pageJobs.createdAt),
  });

export const findActivePageJobByRef = async (providerRef: string) =>
  db.query.pageJobs.findFirst({
    where: and(eq(pageJobs.providerRef, providerRef), inArray(pageJobs.stage, ACTIVE_STAGES)),
    orderBy: desc(pageJobs.createdAt),
  });

export const setPageJobStage = async (
  jobId: string,
  stage: PageJobStage,
  patch: Partial<Pick<PageJobRow, "provider" | "providerRef" | "error" | "attempts">> = {},
) => {
  await db
    .update(pageJobs)
    .set({ stage, updatedAt: new Date(), ...patch })
    .where(and(eq(pageJobs.id, jobId), inArray(pageJobs.stage, ACTIVE_STAGES)));
};

export const listPageJobs = async ({ userId, seriesId }: { userId: string; seriesId: string }) => {
  await sweepStalePageJobs();
  const recent = new Date(Date.now() - RECENT_MS);
  return db.query.pageJobs.findMany({
    where: and(
      eq(pageJobs.userId, userId),
      eq(pageJobs.seriesId, seriesId),
      or(inArray(pageJobs.stage, ACTIVE_STAGES), gt(pageJobs.updatedAt, recent)),
    ),
    orderBy: desc(pageJobs.createdAt),
    limit: 500,
  });
};

// ---------------------------------------------------------------------------
// Executors

/**
 * One try of the AI pipeline. Busy providers are not retried here: the
 * queue puts the job back and cools down (see ./queue), so the two retry
 * mechanisms do not multiply.
 */
const executeAiJob: JobExecutor = async (job) => {
  const image = await getOwnedImage(job.imageId, job.userId);
  if (!image) throw new JobSetupError("The page no longer exists");
  const user = await db.query.users.findFirst({ where: eq(users.id, job.userId) });
  const stored = (user?.settings || {}) as Partial<TranslationSettings>;
  const settings = resolvePageSettings(stored, job.options || {});
  const problem = aiSettingsProblem(settings.ai);
  if (problem) throw new JobSetupError(problem);
  const seriesRow = await db.query.series.findFirst({
    where: eq(series.id, job.seriesId),
    columns: { name: true, originalTitle: true, author: true, contentMode: true },
  });
  const context = {
    seriesTitle: seriesRow?.name,
    originalTitle: seriesRow?.originalTitle,
    author: seriesRow?.author,
    adult: seriesRow?.contentMode === "adult_verified",
  };
  const hooks: PipelineHooks = {
    onStage: (stage) => setPageJobStage(job.id, stage),
    shouldContinue: () => isPageJobActive(job.id),
  };
  const recorder = ledgerRecorder({ userId: job.userId, imageId: image.id, jobId: job.id });
  const completed = await trackModelCalls(recorder.observe, () =>
    // A cancelled job stops before its next model request, not minutes later.
    withCallGate(
      () => isPageJobActive(job.id),
      () => translatePage({ image, settings, context, hooks }),
    ),
  ).finally(recorder.flush);
  return { usage: completed.usage, cost: completed.cost };
};

/** Free migration: re-typesets a v1 page from its stored bubbles. */
const executeMigrationJob: JobExecutor = async (job) => {
  const image = await getOwnedImage(job.imageId, job.userId);
  if (!image) throw new JobSetupError("The page no longer exists");
  await setPageJobStage(job.id, "rendering");
  // The runner ignores a failure of a job that is no longer active.
  if (!(await isPageJobActive(job.id))) throw new Error("Page job was cancelled");
  const { migrateLegacyPage } = await import("@/server/migration/legacy");
  await migrateLegacyPage(image, { apply: true });
  return { usage: combineUsage([], "none", false), cost: 0 };
};

const executePageJob: JobExecutor = (job) =>
  job.provider === "migration" ? executeMigrationJob(job) : executeAiJob(job);

// ---------------------------------------------------------------------------
// The process's runner

// Survives module reloads in development; one runner state per process.
const globalState = globalThis as unknown as { __pageJobQueue?: RunnerState };
const runnerState = globalState.__pageJobQueue || (globalState.__pageJobQueue = createRunnerState());

let runner: JobRunner | null = null;
export const getPageJobRunner = () =>
  runner || (runner = createJobRunner({ executor: executePageJob, state: runnerState }));

/** Starts queued jobs up to each user's concurrency. Safe to call often. */
export const pumpPageJobs = () => getPageJobRunner().pump();

/**
 * Requeues jobs whose process is gone (no heartbeat) and cancels jobs of
 * removed providers (Gemini Batch, local OCR worker); those pages keep what
 * they had.
 */
export const sweepStalePageJobs = () => getPageJobRunner().sweep();

/**
 * Periodic tick: heartbeats running jobs, requeues orphans, resumes queued
 * jobs after a restart. The interval must stay well under the heartbeat age
 * (90 s) or running jobs would look orphaned to another process.
 */
export const startPageJobScheduler = (intervalMs = 20_000) => {
  if (runnerState.timer) return;
  const tick = () => getPageJobRunner().tick().catch((error) => console.error("Job scheduler tick failed", error));
  runnerState.timer = setInterval(() => void tick(), intervalMs);
  runnerState.timer.unref?.();
  void tick();
};
