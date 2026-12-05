import { auth } from "@/auth";
import { db } from "@/db";
import { users } from "@/db/schema";
import { describeError } from "@/server/errors";
import { pumpPageJobs } from "@/server/jobs/pageJobs";
import { enqueuePages } from "@/server/jobs/queue";
import { aiSettingsProblem } from "@/server/llm/settings";
import { resolvePageSettings } from "@/server/pipeline/translatePage";
import { TranslationSettings } from "@/types";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

type Context = { params: Promise<{ seriesId: string }> };

const bodySchema = z.object({
  /** Explicit pages ("translate selected"); translated pages are queued again. */
  imageIds: z.array(z.string().uuid()).min(1).max(2000).optional(),
  targetLanguage: z.string().min(1).max(100).optional(),
  customInstructions: z.string().max(4000).optional(),
});

/**
 * Queues the pages of a series in one request: the given pages, or every page
 * that is not translated. The server runs them in page order, so the browser
 * can be closed right after. Pages already queued or running are skipped.
 */
export async function POST(request: Request, context: Context) {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const userId = session.user.id;
  const { seriesId } = await context.params;
  if (!z.string().uuid().safeParse(seriesId).success) {
    return NextResponse.json({ error: "Invalid series id" }, { status: 400 });
  }
  const parsed = bodySchema.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request payload" }, { status: 400 });
  try {
    const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
    const stored = (user?.settings || {}) as Partial<TranslationSettings>;
    const problem = aiSettingsProblem(resolvePageSettings(stored).ai);
    if (problem) {
      return NextResponse.json({ error: `${problem} Open Settings → AI providers.` }, { status: 400 });
    }
    const { imageIds, ...options } = parsed.data;
    const result = await enqueuePages({ userId, seriesId, imageIds, options });
    if (!result) return NextResponse.json({ error: "Series not found" }, { status: 404 });
    if (result.queued > 0) void pumpPageJobs();
    return NextResponse.json(result, { status: 202 });
  } catch (error) {
    console.error("Bulk enqueue failed", seriesId, error);
    return NextResponse.json({ error: describeError(error, "Pages could not be queued") }, { status: 500 });
  }
}
