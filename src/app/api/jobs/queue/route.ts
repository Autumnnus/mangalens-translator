import { auth } from "@/auth";
import { describeError } from "@/server/errors";
import { getPageJobRunner, sweepStalePageJobs } from "@/server/jobs/pageJobs";
import { cancelQueuedJobs, getQueueView, writeQueueSettings } from "@/server/jobs/queue";
import { NextResponse } from "next/server";
import { z } from "zod";

/** The signed-in user's queue across every series. Polled by the sidebar. */
export async function GET() {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const runner = getPageJobRunner();
    // Polling doubles as a nudge for the runner after a cold start.
    await sweepStalePageJobs();
    void runner.pump();
    return NextResponse.json(await getQueueView(session.user.id, runner));
  } catch (error) {
    console.error("Queue view failed", error);
    return NextResponse.json({ error: describeError(error, "The queue could not be read") }, { status: 500 });
  }
}

const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("pause") }),
  // Also ends a cooldown: the user decides the models are worth another try.
  z.object({ action: z.literal("resume") }),
  z.object({ action: z.literal("cancel"), seriesId: z.string().uuid().optional() }),
  z.object({ action: z.literal("concurrency"), concurrency: z.number().int().min(1).max(10) }),
]);

/** Pause, resume, cancel everything (optionally one series), pages at once. */
export async function POST(request: Request) {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const userId = session.user.id;
  const parsed = actionSchema.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "Invalid queue action" }, { status: 400 });
  try {
    const runner = getPageJobRunner();
    const body = parsed.data;
    let cancelled: number | undefined;
    switch (body.action) {
      case "pause":
        await writeQueueSettings(userId, { paused: true });
        break;
      case "resume":
        await writeQueueSettings(userId, { paused: false });
        runner.clearCooldown(userId);
        break;
      case "cancel":
        cancelled = await cancelQueuedJobs({ userId, seriesId: body.seriesId });
        break;
      case "concurrency":
        await writeQueueSettings(userId, { concurrency: body.concurrency });
        break;
    }
    await runner.pump();
    return NextResponse.json({ ...(await getQueueView(userId, runner)), cancelled });
  } catch (error) {
    console.error("Queue action failed", error);
    return NextResponse.json({ error: describeError(error, "The queue could not be changed") }, { status: 500 });
  }
}
