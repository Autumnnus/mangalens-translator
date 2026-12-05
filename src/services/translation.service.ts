import { EnqueueResult, PageJobSummary, QueueView } from "@/types";

/** Client wrapper for the server-side page job model. */

export interface TranslatePageOptions {
  targetLanguage?: string;
  customInstructions?: string;
}

export type TranslateRequestError = Error & { status?: number };

const parse = async <T>(response: Response, fallback: string): Promise<T> => {
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) {
    const error = new Error(data.error || fallback) as TranslateRequestError;
    error.status = response.status;
    throw error;
  }
  return data;
};

/** Queues a page job; returns the job (existing one if the page is already running). */
export const startPageJob = (imageId: string, options: TranslatePageOptions) =>
  fetch(`/api/pages/${encodeURIComponent(imageId)}/translate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify(options),
  }).then((response) =>
    parse<{ job: PageJobSummary; existing?: boolean }>(response, "Translation could not be queued"),
  );

export const listPageJobs = (seriesId: string) =>
  fetch(`/api/jobs?seriesId=${encodeURIComponent(seriesId)}`, {
    cache: "no-store",
    credentials: "same-origin",
  }).then((response) => parse<{ jobs: PageJobSummary[] }>(response, "Jobs could not be read"));

export const cancelPageJob = (jobId: string) =>
  fetch(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, {
    method: "POST",
    credentials: "same-origin",
  }).then((response) => parse<{ job: PageJobSummary }>(response, "Job could not be cancelled"));

/** Queues pages of a series in one request (all untranslated, or the given ones). */
export const enqueueSeriesPages = (
  seriesId: string,
  body: TranslatePageOptions & { imageIds?: string[] },
) =>
  fetch(`/api/series/${encodeURIComponent(seriesId)}/translate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify(body),
  }).then((response) => parse<EnqueueResult>(response, "Pages could not be queued"));

export const getJobQueue = () =>
  fetch("/api/jobs/queue", { cache: "no-store", credentials: "same-origin" }).then((response) =>
    parse<QueueView>(response, "The queue could not be read"),
  );

export type QueueAction =
  | { action: "pause" }
  | { action: "resume" }
  | { action: "cancel"; seriesId?: string }
  | { action: "concurrency"; concurrency: number };

export const sendQueueAction = (body: QueueAction) =>
  fetch("/api/jobs/queue", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify(body),
  }).then((response) =>
    parse<QueueView & { cancelled?: number }>(response, "The queue could not be changed"),
  );
