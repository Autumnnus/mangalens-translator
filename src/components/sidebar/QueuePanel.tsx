"use client";

import { useQueryClient } from "@tanstack/react-query";
import { Clock, ListOrdered, Pause, Play, Square } from "lucide-react";
import React, { useCallback, useState } from "react";
import { useConfirm } from "../../hooks/useConfirm";
import { isQueueLive, useJobQueue } from "../../hooks/useJobQueue";
import { jobKeys } from "../../hooks/usePageJobs";
import { seriesKeys } from "../../hooks/useSeriesQueries";
import { cancelPageJob } from "../../services/translation.service";
import { useSeriesStore } from "../../stores/useSeriesStore";
import { useUIStore } from "../../stores/useUIStore";
import { QueueJobView, QueueView } from "../../types";
import { cn } from "../../utils/cn";
import { describeQueueState } from "../../utils/queue";
import { Button, IconButton, Mono, SectionLabel, Spinner } from "../ui";
import QueueDialog, { QueueActionsProps, QueueJobRow } from "./QueueDialog";

const MAX_ROWS = 4;

export interface QueuePanelViewProps extends QueueActionsProps {
  activeSeriesId?: string | null;
  collapsed?: boolean;
  onOpenDialog: () => void;
}

const modeTone = {
  idle: "text-ink-3",
  running: "text-ink-2",
  paused: "text-warn",
  cooldown: "text-warn",
} as const;

/**
 * The user's queue across every series, pinned under the series list:
 * state, pause/resume, cancel all, the next few pages and a way to the
 * full list. Presentational; QueuePanel feeds it.
 */
export const QueuePanelView: React.FC<QueuePanelViewProps> = ({
  collapsed = false,
  activeSeriesId,
  onOpenDialog,
  ...actions
}) => {
  const { view, pending, onPause, onResume, onCancelAll, onCancelJob, cancellingJobId } = actions;
  const state = describeQueueState(view);
  const total = view.running.length + view.queued.length;

  if (collapsed) {
    return (
      <button
        type="button"
        onClick={onOpenDialog}
        className={cn("flex w-full items-center justify-center border-t border-line py-2 hover:bg-page-2", modeTone[state.mode])}
        title={`Queue: ${state.text}`}
        aria-label={`Queue: ${state.text}`}
      >
        {state.mode === "paused" ? (
          <Pause className="h-4 w-4" aria-hidden="true" />
        ) : state.mode === "cooldown" ? (
          <Clock className="h-4 w-4" aria-hidden="true" />
        ) : state.mode === "idle" ? (
          <ListOrdered className="h-4 w-4" aria-hidden="true" />
        ) : (
          <Spinner size="xs" className="text-action" label={state.text} />
        )}
      </button>
    );
  }

  const rows = [...view.running, ...view.queued].slice(0, MAX_ROWS);
  const paused = state.mode === "paused" || state.mode === "cooldown";

  return (
    <section aria-label="Queue" className="shrink-0 border-t border-line bg-page px-2 pb-2 pt-2">
      <div className="flex items-center gap-1 px-1 pb-1">
        <SectionLabel className="flex-1">Queue</SectionLabel>
        {paused ? (
          <IconButton
            label={state.mode === "cooldown" ? "Resume now" : "Resume the queue"}
            size="sm"
            variant="ghost"
            className="text-action"
            loading={pending === "resume"}
            onClick={onResume}
          >
            <Play />
          </IconButton>
        ) : (
          <IconButton
            label="Pause the queue (running pages finish)"
            size="sm"
            loading={pending === "pause"}
            disabled={total === 0}
            onClick={onPause}
          >
            <Pause />
          </IconButton>
        )}
        <IconButton
          label="Cancel every queued and running page"
          size="sm"
          variant="danger"
          loading={pending === "cancel"}
          disabled={total === 0}
          onClick={onCancelAll}
        >
          <Square />
        </IconButton>
      </div>
      <p
        aria-live="polite"
        className={cn("flex items-center gap-1.5 px-1.5 pb-1.5 text-xs", modeTone[state.mode])}
        title={view.state.cooldown?.reason}
      >
        {state.mode === "cooldown" && <Clock aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />}
        {state.mode === "paused" && <Pause aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />}
        <span className="min-w-0 truncate">{state.text}</span>
      </p>
      {rows.length > 0 && (
        <ul className="flex flex-col">
          {rows.map((job) => (
            <QueueJobRow
              key={job.id}
              job={job}
              activeSeriesId={activeSeriesId}
              cancelling={cancellingJobId === job.id}
              onCancel={onCancelJob}
            />
          ))}
        </ul>
      )}
      <Button size="sm" variant="ghost" full className="mt-1 justify-between" onClick={onOpenDialog}>
        <span>View queue</span>
        {total > rows.length && <Mono className="text-xs text-ink-3">+{total - rows.length} more</Mono>}
      </Button>
    </section>
  );
};

/** True when the sidebar has something to show: live queue or recent jobs. */
const worthShowing = (view?: QueueView): view is QueueView =>
  !!view && (isQueueLive(view) || view.recent.some((job) => job.stage === "failed"));

const QueuePanel: React.FC<{ collapsed?: boolean }> = ({ collapsed = false }) => {
  const activeSeriesId = useSeriesStore((state) => state.activeSeriesId);
  const showToast = useUIStore((state) => state.showToast);
  const queryClient = useQueryClient();
  const { confirm } = useConfirm();
  const { view, pending, pause, resume, cancelAll, refetch } = useJobQueue();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [cancellingJobId, setCancellingJobId] = useState<string | null>(null);

  const onCancelJob = useCallback(
    async (job: QueueJobView) => {
      setCancellingJobId(job.id);
      try {
        await cancelPageJob(job.id);
        showToast(`${job.fileName}: cancelled.`, "info", 3000);
      } catch (error) {
        showToast(error instanceof Error ? error.message : "Could not cancel the job.", "error", 5000);
      } finally {
        setCancellingJobId(null);
        void refetch();
        queryClient.invalidateQueries({ queryKey: jobKeys.series(job.seriesId) });
        queryClient.invalidateQueries({ queryKey: seriesKeys.images(job.seriesId) });
      }
    },
    [queryClient, refetch, showToast],
  );

  const onCancelAll = useCallback(() => {
    if (!view) return;
    const count = view.running.length + view.queued.length;
    confirm({
      title: "Cancel the whole queue?",
      message: `${count} page${count === 1 ? "" : "s"} in every series stop. Pages that were translated before keep their translation.`,
      onConfirm: () => void cancelAll(),
      type: "danger",
    });
  }, [cancelAll, confirm, view]);

  if (!worthShowing(view) && !dialogOpen) return null;
  if (!view) return null;

  const actions: QueueActionsProps = {
    view,
    pending,
    cancellingJobId,
    onPause: () => void pause(),
    onResume: () => void resume(),
    onCancelAll,
    onCancelJob: (job) => void onCancelJob(job),
  };

  return (
    <>
      <QueuePanelView
        {...actions}
        collapsed={collapsed}
        activeSeriesId={activeSeriesId}
        onOpenDialog={() => setDialogOpen(true)}
      />
      <QueueDialog
        {...actions}
        open={dialogOpen}
        onClose={() => setDialogOpen(false)}
        activeSeriesId={activeSeriesId}
      />
    </>
  );
};

export default React.memo(QueuePanel);
