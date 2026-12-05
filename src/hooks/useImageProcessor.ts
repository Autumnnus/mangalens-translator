import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import {
  cancelPageJob,
  enqueueSeriesPages,
  startPageJob,
} from "../services/translation.service";
import { useSeriesStore } from "../stores/useSeriesStore";
import { useSettingsStore } from "../stores/useSettingsStore";
import { useUIStore } from "../stores/useUIStore";
import { ProcessedImage } from "../types";
import { queueKeys } from "./useJobQueue";
import { jobKeys, usePageJobs } from "./usePageJobs";
import { seriesKeys, useSeriesImagesQuery } from "./useSeriesQueries";

/**
 * Starts and cancels page jobs. All work (detection, translation, cleaning,
 * typesetting, upload, retries) runs on the server; progress arrives through
 * the polled job list, so nothing here waits for a page to finish.
 */
export const useImageProcessor = () => {
  const activeSeriesId = useSeriesStore((state) => state.activeSeriesId);
  const { data: images } = useSeriesImagesQuery(activeSeriesId);
  const { byImage, hasActive, refetch } = usePageJobs(activeSeriesId);
  const queryClient = useQueryClient();
  const showToast = useUIStore((state) => state.showToast);
  const { settings } = useSettingsStore();

  const refresh = useCallback(
    (seriesId: string) => {
      queryClient.invalidateQueries({ queryKey: jobKeys.series(seriesId) });
      queryClient.invalidateQueries({ queryKey: seriesKeys.images(seriesId) });
      queryClient.invalidateQueries({ queryKey: queueKeys.all });
    },
    [queryClient],
  );

  const jobOptions = useCallback(
    () => ({
      targetLanguage: settings.targetLanguage,
      customInstructions: settings.customInstructions,
    }),
    [settings],
  );

  /** Queues one page. Resolves true when the job was accepted. */
  const processImage = useCallback(
    async (image: ProcessedImage, _retryCount = 0, _isManual = false): Promise<boolean> => {
      if (!activeSeriesId) return false;
      queryClient.setQueryData<ProcessedImage[]>(seriesKeys.images(activeSeriesId), (old) =>
        old?.map((img) => (img.id === image.id ? { ...img, status: "processing" } : img)) || [],
      );
      try {
        const { existing } = await startPageJob(image.id, jobOptions());
        if (existing) {
          showToast(`${image.fileName}: already in progress.`, "info", 3000);
        }
        refresh(activeSeriesId);
        return true;
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown translation error";
        showToast(`${image.fileName}: ${message}`, "error", 6500);
        refresh(activeSeriesId);
        return false;
      }
    },
    [activeSeriesId, jobOptions, queryClient, refresh, showToast],
  );

  const cancelProcessing = useCallback(
    async (imageId: string) => {
      if (!activeSeriesId) return;
      const job = byImage.get(imageId);
      if (!job) return;
      try {
        await cancelPageJob(job.id);
      } catch (error) {
        console.error("Failed to cancel processing", error);
      }
      refresh(activeSeriesId);
    },
    [activeSeriesId, byImage, refresh],
  );

  /**
   * Queues pages on the server in one request: every page that is not
   * translated, or the given ones. The server runs them in page order, so
   * the tab can be closed as soon as this returns.
   */
  const queuePages = useCallback(
    async (imageIds?: string[]) => {
      if (!activeSeriesId) return null;
      try {
        const result = await enqueueSeriesPages(activeSeriesId, { ...jobOptions(), imageIds });
        refresh(activeSeriesId);
        void refetch();
        return result;
      } catch (error) {
        showToast(error instanceof Error ? error.message : "Pages could not be queued.", "error", 6500);
        refresh(activeSeriesId);
        return null;
      }
    },
    [activeSeriesId, jobOptions, refetch, refresh, showToast],
  );

  /** Queues every page that is not completed. */
  const processAll = useCallback(async () => {
    if (!activeSeriesId || !images || images.length === 0) return;
    const result = await queuePages();
    if (!result) return;
    if (result.queued === 0) {
      showToast(
        result.alreadyActive > 0 ? "Every remaining page is already queued." : "Every page is already translated.",
        "info",
        4000,
      );
      return;
    }
    showToast(
      `${result.queued} page${result.queued === 1 ? "" : "s"} queued. The server keeps working if you close this tab.`,
      "success",
      6000,
    );
  }, [activeSeriesId, images, queuePages, showToast]);

  /** Queues the given pages, translated ones included. */
  const processSelected = useCallback(
    async (imageIds: string[]) => {
      if (imageIds.length === 0) return;
      const result = await queuePages(imageIds);
      if (!result) return;
      const skipped = result.alreadyActive ? ` ${result.alreadyActive} already in the queue.` : "";
      showToast(
        `${result.queued} selected page${result.queued === 1 ? "" : "s"} queued.${skipped}`,
        result.queued > 0 ? "success" : "info",
        5000,
      );
    },
    [queuePages, showToast],
  );

  return { processImage, processAll, processSelected, cancelProcessing, isProcessingAll: hasActive };
};
