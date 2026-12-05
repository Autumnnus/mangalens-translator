"use client";

import { Clock, ListOrdered, Pause, Play, Square, X } from "lucide-react";
import React from "react";
import { QueueJobView, QueueView } from "../../types";
import { describeQueueState } from "../../utils/queue";
import { describeJobStatus } from "../../utils/stages";
import { Button, Chip, IconButton, Modal, Mono, SectionLabel, StageBar } from "../ui";

/** Rows rendered per list; a chapter rarely has more. */
const MAX_LIST = 200;

export interface QueueActionsProps {
  view: QueueView;
  /** The action in flight ("pause", "resume", "cancel"). */
  pending?: string;
  cancellingJobId?: string | null;
  onPause: () => void;
  onResume: () => void;
  onCancelAll: () => void;
  onCancelJob: (job: QueueJobView) => void;
}

interface QueueDialogProps extends QueueActionsProps {
  open: boolean;
  onClose: () => void;
  /** Rows of this series do not repeat the series name. */
  activeSeriesId?: string | null;
}

export const pageLabel = (job: QueueJobView) => `p.${String(job.pageNumber).padStart(3, "0")}`;

/** One job: page, series, status, error, cancel. Shared by the panel and the dialog. */
export const QueueJobRow: React.FC<{
  job: QueueJobView;
  activeSeriesId?: string | null;
  cancelling?: boolean;
  onCancel?: (job: QueueJobView) => void;
  /** Dialog rows show the file name and the full error. */
  detailed?: boolean;
}> = ({ job, activeSeriesId, cancelling, onCancel, detailed = false }) => {
  const status = describeJobStatus(job);
  const otherSeries = job.seriesId !== activeSeriesId;
  const running = status.active && job.stage !== "queued";
  return (
    <li className="flex items-start gap-2 rounded-control px-1.5 py-1.5 hover:bg-page-2">
      <Mono className="w-9 shrink-0 pt-px text-xs text-ink-3">
        {job.position !== undefined ? `#${job.position}` : pageLabel(job)}
      </Mono>
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex min-w-0 items-center gap-1.5 text-xs">
          {job.position !== undefined && <Mono className="shrink-0 text-ink-2">{pageLabel(job)}</Mono>}
          <span
            className={
              status.tone === "danger"
                ? "shrink-0 text-shu"
                : status.tone === "ok"
                  ? "shrink-0 text-ok"
                  : status.tone === "warn"
                    ? "shrink-0 text-warn"
                    : "shrink-0 text-ink-2"
            }
          >
            {status.label}
          </span>
          {(otherSeries || detailed) && (
            <span className="min-w-0 truncate text-ink-3" title={job.seriesName}>
              · {job.seriesName}
            </span>
          )}
        </span>
        {detailed && (
          <span className="truncate text-xs text-ink-3" title={job.fileName}>
            {job.fileName}
          </span>
        )}
        {running && <StageBar stages={status.stages} size="sm" label={status.label} />}
        {status.error && (
          <span
            className={
              detailed
                ? "line-clamp-3 break-words text-xs text-ink-3"
                : "truncate text-xs text-ink-3"
            }
            title={status.error}
          >
            {status.error}
          </span>
        )}
      </span>
      {onCancel && status.active && (
        <IconButton
          label={`Cancel ${job.fileName}`}
          size="sm"
          variant="danger"
          loading={cancelling}
          onClick={() => onCancel(job)}
        >
          <X />
        </IconButton>
      )}
    </li>
  );
};

/** Pause or resume, plus "cancel all". Wraps on narrow screens. */
export const QueueControls: React.FC<QueueActionsProps & { size?: "sm" | "md" }> = ({
  view,
  pending,
  onPause,
  onResume,
  onCancelAll,
  size = "sm",
}) => {
  const { mode } = describeQueueState(view);
  const hasJobs = view.running.length + view.queued.length > 0;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {mode === "paused" || mode === "cooldown" ? (
        <Button
          size={size}
          variant="primary"
          icon={<Play />}
          loading={pending === "resume"}
          onClick={onResume}
          title={mode === "cooldown" ? "Stop waiting and start the next page now" : "Start queued pages again"}
        >
          {mode === "cooldown" ? "Resume now" : "Resume"}
        </Button>
      ) : (
        <Button
          size={size}
          icon={<Pause />}
          loading={pending === "pause"}
          disabled={!hasJobs}
          onClick={onPause}
          title="Start no new pages; running pages finish"
        >
          Pause
        </Button>
      )}
      <Button
        size={size}
        variant="danger"
        icon={<Square />}
        loading={pending === "cancel"}
        disabled={!hasJobs}
        onClick={onCancelAll}
        title="Cancel every queued and running page"
      >
        Cancel all
      </Button>
    </div>
  );
};

const List: React.FC<{
  title: string;
  jobs: QueueJobView[];
  empty?: string;
  rowProps: Omit<React.ComponentProps<typeof QueueJobRow>, "job">;
  cancellingJobId?: string | null;
}> = ({ title, jobs, empty, rowProps, cancellingJobId }) => {
  if (jobs.length === 0 && !empty) return null;
  return (
    <section className="flex flex-col gap-1">
      <div className="flex items-center justify-between px-1.5">
        <SectionLabel>{title}</SectionLabel>
        <Mono className="text-xs text-ink-3">{jobs.length}</Mono>
      </div>
      {jobs.length === 0 ? (
        <p className="px-1.5 py-1 text-xs text-ink-3">{empty}</p>
      ) : (
        <ul className="flex flex-col">
          {jobs.slice(0, MAX_LIST).map((job) => (
            <QueueJobRow key={job.id} job={job} {...rowProps} cancelling={cancellingJobId === job.id} />
          ))}
        </ul>
      )}
      {jobs.length > MAX_LIST && (
        <p className="px-1.5 text-xs text-ink-3">and {jobs.length - MAX_LIST} more</p>
      )}
    </section>
  );
};

/** The whole queue: running, waiting in order, recently finished. */
const QueueDialog: React.FC<QueueDialogProps> = ({ open, onClose, activeSeriesId, ...actions }) => {
  const { view, cancellingJobId, onCancelJob } = actions;
  const state = describeQueueState(view);
  const rowProps = { activeSeriesId, onCancel: onCancelJob, detailed: true };
  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      icon={<ListOrdered />}
      title="Queue"
      description={
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span>{state.text}</span>
          <Chip size="sm" tone="neutral" title="Pages translated at once">
            ×{view.state.concurrency} at once
          </Chip>
        </span>
      }
      footer={<QueueControls {...actions} size="md" />}
    >
      <div className="flex flex-col gap-4">
        {state.mode === "cooldown" && view.state.cooldown && (
          <p className="flex items-start gap-2 rounded-control border border-warn/40 bg-warn-soft px-3 py-2 text-xs text-warn">
            <Clock aria-hidden="true" className="mt-px h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 break-words">{view.state.cooldown.reason}</span>
          </p>
        )}
        <List title="Running" jobs={view.running} rowProps={rowProps} cancellingJobId={cancellingJobId} />
        <List
          title="Queued"
          jobs={view.queued}
          empty="Nothing waiting."
          rowProps={rowProps}
          cancellingJobId={cancellingJobId}
        />
        <List title="Recently finished" jobs={view.recent} rowProps={rowProps} />
      </div>
    </Modal>
  );
};

export default QueueDialog;
