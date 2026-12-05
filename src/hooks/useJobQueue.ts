import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { getJobQueue, QueueAction, sendQueueAction } from "../services/translation.service";
import { useUIStore } from "../stores/useUIStore";
import { QueueView } from "../types";
import { seriesKeys } from "./useSeriesQueries";

export const queueKeys = {
  all: ["job-queue"] as const,
};

/** Something is running, waiting, paused or cooling down: worth polling. */
export const isQueueLive = (view?: QueueView) =>
  !!view && (view.running.length > 0 || view.queued.length > 0 || view.state.paused || !!view.state.cooldown);

/**
 * The signed-in user's queue across every series, polled while anything is
 * running or waiting. Actions answer with the new view.
 */
export const useJobQueue = (enabled = true) => {
  const queryClient = useQueryClient();
  const showToast = useUIStore((state) => state.showToast);

  const query = useQuery({
    queryKey: queueKeys.all,
    queryFn: getJobQueue,
    enabled,
    refetchInterval: (state) => {
      const view = state.state.data;
      if (!view) return false;
      if (view.running.length > 0 || (view.queued.length > 0 && !view.state.paused && !view.state.cooldown)) return 3000;
      return isQueueLive(view) ? 10_000 : false;
    },
    refetchOnWindowFocus: true,
    staleTime: 1000,
  });

  const mutation = useMutation({
    mutationFn: sendQueueAction,
    onSuccess: (view, action) => {
      queryClient.setQueryData(queueKeys.all, view);
      if (action.action === "cancel") {
        // Pages of any series may have changed status.
        queryClient.invalidateQueries({ queryKey: ["page-jobs"] });
        queryClient.invalidateQueries({ queryKey: seriesKeys.all });
        const count = view.cancelled ?? 0;
        showToast(count ? `${count} job${count === 1 ? "" : "s"} cancelled.` : "Nothing to cancel.", "info", 3500);
      }
    },
    onError: (error) => {
      showToast(error instanceof Error ? error.message : "The queue could not be changed.", "error", 5000);
    },
  });

  const { mutateAsync } = mutation;
  // Errors are shown by onError; callers only need to know it finished.
  const run = useCallback((action: QueueAction) => mutateAsync(action).catch(() => null), [mutateAsync]);
  const pause = useCallback(() => run({ action: "pause" }), [run]);
  const resume = useCallback(() => run({ action: "resume" }), [run]);
  const cancelAll = useCallback((seriesId?: string) => run({ action: "cancel", seriesId }), [run]);
  const setConcurrency = useCallback((concurrency: number) => run({ action: "concurrency", concurrency }), [run]);

  return {
    view: query.data,
    isLoading: query.isLoading,
    refetch: query.refetch,
    /** The action in flight, for button spinners. */
    pending: mutation.isPending ? mutation.variables?.action : undefined,
    pause,
    resume,
    cancelAll,
    setConcurrency,
  };
};
