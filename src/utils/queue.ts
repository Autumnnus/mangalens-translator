import { QueueView } from "../types";

export type QueueMode = "idle" | "running" | "paused" | "cooldown";

/** "19:40", or "Tue 19:40" when it is not today. */
export const formatClock = (iso: string, now = new Date()) => {
  const date = new Date(iso);
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return date.toDateString() === now.toDateString()
    ? time
    : `${date.toLocaleDateString([], { weekday: "short" })} ${time}`;
};

/** One line for the queue header: what the queue is doing right now. */
export const describeQueueState = (view: QueueView): { mode: QueueMode; text: string } => {
  const running = view.running.length;
  const queued = view.queued.length;
  const counts = [running ? `${running} running` : "", queued ? `${queued} queued` : ""].filter(Boolean).join(" · ");
  if (view.state.paused) {
    return { mode: "paused", text: counts ? `Paused · ${counts}` : "Paused" };
  }
  if (view.state.cooldown) {
    return { mode: "cooldown", text: `Waiting for the models until ${formatClock(view.state.cooldown.until)}` };
  }
  if (running || queued) return { mode: "running", text: counts };
  return { mode: "idle", text: "Nothing queued" };
};
