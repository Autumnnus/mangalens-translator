/**
 * The page job queue against a real Postgres, with a fake executor (no S3,
 * no model calls):
 *
 *   docker run --rm -d --name mangalens-queue-test -e POSTGRES_PASSWORD=test \
 *     -e POSTGRES_DB=queue_test -p 55432:5432 postgres:15-alpine
 *   DATABASE_URL=postgres://postgres:test@127.0.0.1:55432/queue_test npx drizzle-kit push --force
 *   QUEUE_TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:55432/queue_test npx tsx scripts/dev/queue-test.ts
 *
 * Refuses to run without QUEUE_TEST_DATABASE_URL: it deletes every row of
 * the tables it uses.
 */

const url = process.env.QUEUE_TEST_DATABASE_URL;
if (!url) {
  console.error("Set QUEUE_TEST_DATABASE_URL to a throwaway database.");
  process.exit(2);
}
process.env.DATABASE_URL = url;

type Behaviour =
  | { kind: "ok"; delay?: number }
  | { kind: "fail"; error: unknown; delay?: number }
  | { kind: "wait" };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const main = async () => {
  const { db, client } = await import("../../src/db");
  const { images, pageJobs, series, users } = await import("../../src/db/schema");
  const q = await import("../../src/server/jobs/queue");
  const { ModelCallError } = await import("../../src/server/llm/types");
  const { asc, eq, sql } = await import("drizzle-orm");

  let failed = 0;
  let total = 0;
  const check = (name: string, ok: boolean, detail = "") => {
    total += 1;
    if (!ok) failed += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  };

  // --- Fixtures ------------------------------------------------------------
  await db.delete(pageJobs);
  await db.delete(images);
  await db.delete(series);
  await db.delete(users);
  const [user] = await db.insert(users).values({ email: "queue-test@example.test", settings: { targetLanguage: "English" } }).returning();
  const [main1] = await db.insert(series).values({ name: "Series A", userId: user.id }).returning();
  const [other] = await db.insert(series).values({ name: "Series B", userId: user.id }).returning();
  // Inserted out of page order: the queue must follow sequenceNumber, not insertion.
  const order = [7, 2, 11, 4, 1, 9, 12, 3, 6, 10, 5, 8];
  for (const n of order) {
    await db.insert(images).values({
      seriesId: main1.id,
      fileName: `p${String(n).padStart(3, "0")}.jpg`,
      originalKey: `test/a/${n}.jpg`,
      sequenceNumber: n,
      // Even pages already have a render.
      translatedKey: n % 2 === 0 ? `test/a/${n}.out.jpg` : null,
    });
  }
  for (const n of [1, 2, 3]) {
    await db.insert(images).values({ seriesId: other.id, fileName: `b${n}.jpg`, originalKey: `test/b/${n}.jpg`, sequenceNumber: n });
  }
  const pagesA = await db.select().from(images).where(eq(images.seriesId, main1.id)).orderBy(asc(images.sequenceNumber));
  const pagesB = await db.select().from(images).where(eq(images.seriesId, other.id)).orderBy(asc(images.sequenceNumber));
  const seqOf = new Map([...pagesA, ...pagesB].map((page) => [page.id, page.sequenceNumber ?? 0]));
  const idA = (n: number) => pagesA.find((page) => page.sequenceNumber === n)!.id;

  // --- Fake executor ---------------------------------------------------------
  const plans = new Map<string, Behaviour[]>();
  const gates = new Map<string, () => void>();
  const started: string[] = [];
  let inflight = 0;
  let maxInflight = 0;
  const executor: import("../../src/server/jobs/queue").JobExecutor = async (job) => {
    started.push(job.imageId);
    inflight += 1;
    maxInflight = Math.max(maxInflight, inflight);
    try {
      const behaviour = plans.get(job.imageId)?.shift() || { kind: "ok", delay: 15 };
      if (behaviour.kind === "wait") {
        await new Promise<void>((resolve) => gates.set(job.imageId, resolve));
      } else {
        await sleep(behaviour.delay ?? 15);
        if (behaviour.kind === "fail") throw behaviour.error;
      }
      return { usage: { promptTokenCount: 0, candidatesTokenCount: 0, thoughtsTokenCount: 0, totalTokenCount: 0 }, cost: 0 };
    } finally {
      inflight -= 1;
    }
  };

  const runners: import("../../src/server/jobs/queue").JobRunner[] = [];
  const newRunner = (timing: Partial<import("../../src/server/jobs/queue").RunnerTiming> = {}) => {
    const runner = q.createJobRunner({ executor, timing: { cooldownBaseMs: 400, cooldownMaxMs: 1500, ...timing } });
    runners.push(runner);
    return runner;
  };

  const waitFor = async (what: string, predicate: () => Promise<boolean> | boolean, timeoutMs = 8000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (await predicate()) return true;
      await sleep(25);
    }
    console.log(`      (timed out waiting for ${what})`);
    return false;
  };

  const jobs = () =>
    db.select().from(pageJobs).orderBy(asc(pageJobs.createdAt), asc(pageJobs.id));
  const countStage = async (stage: string) => (await jobs()).filter((job) => job.stage === stage).length;
  const releaseAll = () => {
    for (const [id, release] of gates) {
      gates.delete(id);
      release();
    }
  };

  /** Stops every runner, lets their jobs end, and empties the queue. */
  const reset = async (concurrency = 2) => {
    releaseAll();
    for (const runner of runners) runner.stop();
    await waitFor("runners to drain", () => runners.every((runner) => runner.state.running.size === 0 && !runner.state.pumping));
    runners.length = 0;
    plans.clear();
    started.length = 0;
    inflight = 0;
    maxInflight = 0;
    await db.delete(pageJobs);
    await db
      .update(images)
      .set({ status: sql`case when ${images.translatedKey} is not null then 'completed' else 'idle' end` });
    await db.update(users).set({ settings: { targetLanguage: "English", queue: { concurrency } } }).where(eq(users.id, user.id));
  };

  const busy = (status = 503) => new ModelCallError("The model is overloaded. Please try again later.", { status });

  // 1. Bulk enqueue: page order, idempotent, explicit pages.
  await reset();
  {
    const first = await q.enqueuePages({ userId: user.id, seriesId: main1.id });
    const rows = await jobs();
    const seqs = rows.map((job) => seqOf.get(job.imageId));
    const increasing = rows.every((job, index) => index === 0 || job.createdAt.getTime() > rows[index - 1].createdAt.getTime());
    check(
      "bulk enqueue queues the untranslated pages in page order with increasing created_at",
      first?.queued === 6 && first.alreadyDone === 6 && JSON.stringify(seqs) === JSON.stringify([1, 3, 5, 7, 9, 11]) && increasing,
      `queued ${first?.queued}, done ${first?.alreadyDone}, order ${seqs.join(",")}`,
    );
    const again = await q.enqueuePages({ userId: user.id, seriesId: main1.id });
    check("bulk enqueue is idempotent", again?.queued === 0 && again.alreadyActive === 6 && (await jobs()).length === 6, JSON.stringify(again));
    const explicit = await q.enqueuePages({ userId: user.id, seriesId: main1.id, imageIds: [idA(4), idA(2), idA(3)] });
    const explicitRows = (await jobs()).slice(6).map((job) => seqOf.get(job.imageId));
    check(
      "explicit pages: translated ones are queued again, active ones skipped, in page order after the rest",
      explicit?.queued === 2 && explicit.alreadyActive === 1 && JSON.stringify(explicitRows) === "[2,4]",
      `${JSON.stringify(explicit)} order ${explicitRows.join(",")}`,
    );
    const [twice] = await Promise.all([
      q.enqueuePages({ userId: user.id, seriesId: other.id }),
      q.enqueuePages({ userId: user.id, seriesId: other.id }),
    ]);
    const bJobs = (await jobs()).filter((job) => job.seriesId === other.id).length;
    check("two simultaneous requests for one series queue each page once", bJobs === 3, `${bJobs} jobs, first call ${JSON.stringify(twice)}`);
    const pageStatus = await db.select({ status: images.status }).from(images).where(eq(images.id, idA(1)));
    check("queued pages show as processing", pageStatus[0]?.status === "processing");
    const foreign = await q.enqueuePages({ userId: "00000000-0000-0000-0000-000000000000", seriesId: main1.id });
    check("another user's series is refused", foreign === null);
  }

  // 2. Concurrency 1: execution order is page order.
  await reset(1);
  {
    await q.enqueuePages({ userId: user.id, seriesId: main1.id, imageIds: pagesA.map((page) => page.id) });
    const runner = newRunner();
    await runner.pump();
    await waitFor("all completed", async () => (await countStage("completed")) === 12);
    const seqs = started.map((id) => seqOf.get(id));
    check(
      "concurrency 1 runs one page at a time, in page order",
      maxInflight === 1 && JSON.stringify(seqs) === JSON.stringify(pagesA.map((page) => page.sequenceNumber)),
      `max ${maxInflight}, order ${seqs.join(",")}`,
    );
  }

  // 3. Concurrency 3.
  await reset(3);
  {
    for (const page of pagesA) plans.set(page.id, [{ kind: "ok", delay: 80 }]);
    await q.enqueuePages({ userId: user.id, seriesId: main1.id, imageIds: pagesA.map((page) => page.id) });
    const runner = newRunner();
    await runner.pump();
    await waitFor("all completed", async () => (await countStage("completed")) === 12);
    check("concurrency 3 runs three pages at once, never more", maxInflight === 3, `max ${maxInflight}`);
    await q.writeQueueSettings(user.id, { concurrency: 9 });
    check("a stored concurrency above 4 is clamped to 4", (await q.readQueueSettings(user.id)).concurrency === 4);
  }

  // 4. Pause, restart, resume.
  await reset(2);
  {
    for (const page of pagesA.slice(0, 6)) plans.set(page.id, [{ kind: "wait" }, { kind: "wait" }]);
    await q.enqueuePages({ userId: user.id, seriesId: main1.id, imageIds: pagesA.slice(0, 6).map((page) => page.id) });
    const runner = newRunner();
    await runner.pump();
    await waitFor("two running", () => gates.size === 2);
    await q.writeQueueSettings(user.id, { paused: true });
    releaseAll();
    await waitFor("two completed", async () => (await countStage("completed")) === 2);
    await runner.pump();
    await sleep(150);
    check(
      "pause: running pages finish, nothing new starts",
      (await countStage("completed")) === 2 && (await countStage("queued")) === 4 && started.length === 2,
      `started ${started.length}`,
    );
    runner.stop();
    const restarted = newRunner();
    await restarted.tick();
    await sleep(150);
    check("the pause survives a restart (fresh runner state)", started.length === 2 && (await countStage("queued")) === 4);
    await q.writeQueueSettings(user.id, { paused: false });
    await restarted.pump();
    await waitFor("two more running", () => gates.size === 2);
    check("resume starts the next pages in order", started.length === 4 && seqOf.get(started[2]) === 3 && seqOf.get(started[3]) === 4);
  }

  // 5. Cancel all.
  await reset(2);
  {
    for (const page of pagesA) plans.set(page.id, [{ kind: "wait" }]);
    await q.enqueuePages({ userId: user.id, seriesId: main1.id, imageIds: pagesA.slice(0, 6).map((page) => page.id) });
    await q.enqueuePages({ userId: user.id, seriesId: other.id });
    const runner = newRunner();
    await runner.pump();
    await waitFor("two running", () => gates.size === 2);
    const onlyB = await q.cancelQueuedJobs({ userId: user.id, seriesId: other.id });
    check("cancel one series cancels only its jobs", onlyB === 3 && (await countStage("queued")) === 4, `cancelled ${onlyB}`);
    const cancelled = await q.cancelQueuedJobs({ userId: user.id });
    releaseAll();
    await waitFor("runner idle", () => runner.state.running.size === 0);
    await sleep(100);
    const rows = await jobs();
    const statuses = await db.select({ id: images.id, status: images.status, translatedKey: images.translatedKey }).from(images).where(eq(images.seriesId, main1.id));
    const restored = statuses
      .filter((page) => pagesA.slice(0, 6).some((p) => p.id === page.id))
      .every((page) => page.status === (page.translatedKey ? "completed" : "idle"));
    check(
      "cancel all cancels queued and running jobs and restores page statuses",
      cancelled === 6 && rows.every((job) => job.stage === "cancelled") && restored && started.length === 2,
      `cancelled ${cancelled}, stages ${[...new Set(rows.map((job) => job.stage))].join(",")}, started ${started.length}`,
    );
  }

  // 6. Busy models: requeue + cooldown, then success; consecutive failures lengthen it.
  await reset(1);
  {
    const [p1, p2] = [idA(1), idA(3)];
    plans.set(p1, [{ kind: "fail", error: busy() }, { kind: "fail", error: busy(429) }, { kind: "ok" }]);
    await q.enqueuePages({ userId: user.id, seriesId: main1.id, imageIds: [p1, p2] });
    const runner = newRunner();
    const t0 = Date.now();
    await runner.pump();
    // The cooldown is set just before the job row goes back to the queue.
    await waitFor("first failure requeued", async () => (await jobs()).find((job) => job.imageId === p1)?.stage === "queued");
    const first = runner.cooldownOf(user.id)!;
    const firstWait = first.until.getTime() - t0;
    const row = (await jobs()).find((job) => job.imageId === p1)!;
    check(
      "an availability failure requeues the job (counted) and starts a cooldown",
      row.stage === "queued" && row.options?.requeues === 1 && /Waiting for the models/.test(row.error || "") && firstWait >= 350 && firstWait <= 600,
      `stage ${row.stage}, requeues ${row.options?.requeues}, wait ${firstWait} ms, error "${row.error?.slice(0, 60)}"`,
    );
    const imageRow = await db.select({ status: images.status }).from(images).where(eq(images.id, p1));
    check("the page is not failed while it waits", imageRow[0]?.status === "processing");
    await runner.pump();
    await sleep(200);
    check("nothing starts during the cooldown", started.length === 1, `started ${started.length}`);
    await waitFor("second failure", () => started.length >= 2);
    await waitFor("second cooldown", async () => (await jobs()).find((job) => job.imageId === p1)?.options?.requeues === 2);
    const second = runner.cooldownOf(user.id);
    const secondWait = second ? second.until.getTime() - Date.now() : 0;
    check("a second consecutive failure doubles the cooldown", secondWait >= 650 && secondWait <= 850, `wait ${secondWait} ms`);
    await waitFor("both completed", async () => (await countStage("completed")) === 2);
    const seqs = started.map((id) => seqOf.get(id));
    check(
      "after the cooldown the same page runs first and succeeds, then the next",
      JSON.stringify(seqs) === "[1,1,1,3]",
      `order ${seqs.join(",")}`,
    );
    check("a success resets the backoff", runner.state.cooldowns.get(user.id)?.streak !== 2 && !runner.cooldownOf(user.id));
  }

  // 7. Requeue bound.
  await reset(1);
  {
    const p1 = idA(1);
    plans.set(p1, Array.from({ length: 10 }, () => ({ kind: "fail" as const, error: busy() })));
    await q.enqueuePages({ userId: user.id, seriesId: main1.id, imageIds: [p1] });
    const runner = newRunner({ maxRequeues: 2, cooldownBaseMs: 40, cooldownMaxMs: 80 });
    await runner.pump();
    await waitFor("page failed", async () => (await countStage("failed")) === 1);
    const row = (await jobs())[0];
    const imageRow = await db.select({ status: images.status }).from(images).where(eq(images.id, p1));
    check(
      "the requeue bound fails the page with the last error",
      started.length === 3 && row.stage === "failed" && /overloaded/.test(row.error || "") && imageRow[0]?.status === "error",
      `tries ${started.length}, attempts ${row.attempts}, requeues ${row.options?.requeues}, stage ${row.stage}, image ${imageRow[0]?.status}`,
    );
  }

  // 8. Daily quota: cool down until the reset, "resume" clears it.
  await reset(1);
  {
    const p1 = idA(1);
    const resetAt = new Date(Date.now() + 60_000).toISOString();
    plans.set(p1, [{ kind: "fail", error: new ModelCallError("Daily quota exceeded", { status: 429, quota: { scope: "day", resetAt } }) }]);
    await q.enqueuePages({ userId: user.id, seriesId: main1.id, imageIds: [p1] });
    const runner = newRunner();
    await runner.pump();
    await waitFor("requeued", async () => (await jobs())[0]?.stage === "queued");
    const cooldown = runner.cooldownOf(user.id);
    check(
      "a daily-quota error cools down until its reset time",
      cooldown?.until.toISOString() === resetAt && /daily quota/i.test(cooldown?.reason || ""),
      `until ${cooldown?.until.toISOString()} vs ${resetAt}`,
    );
    const view = await q.getQueueView(user.id, runner);
    check("the queue view reports the cooldown", view.state.cooldown?.until === resetAt && view.queued.length === 1 && view.queued[0].position === 1);
    await runner.pump();
    await sleep(150);
    check("nothing starts while the quota is used up", started.length === 1);
    runner.clearCooldown(user.id);
    await runner.pump();
    await waitFor("completed", async () => (await countStage("completed")) === 1);
    const after = (await jobs())[0];
    check(
      "resume clears the cooldown and the page runs",
      started.length === 2 && !runner.cooldownOf(user.id) && after?.stage === "completed",
      `started ${started.length}, stage ${after?.stage}, attempts ${after?.attempts}, error ${after?.error?.slice(0, 80)}`,
    );
  }

  // 9. Other failures fail only that page.
  await reset(1);
  {
    const [p1, p2, p3, p5] = [idA(1), idA(3), idA(5), idA(7)];
    plans.set(p1, [{ kind: "fail", error: new ModelCallError("Invalid request", { status: 400 }) }]);
    plans.set(p2, [{ kind: "fail", error: new ModelCallError("Reading: refused", { status: 503, blocked: true }) }]);
    plans.set(p3, [{ kind: "fail", error: new q.JobSetupError("The page no longer exists") }]);
    await q.enqueuePages({ userId: user.id, seriesId: main1.id, imageIds: [p1, p2, p3, p5] });
    const runner = newRunner();
    await runner.pump();
    await waitFor("all done", async () => (await countStage("failed")) + (await countStage("completed")) === 4);
    const rows = await jobs();
    check(
      "a non-availability failure fails only that page and the next page starts",
      rows.filter((job) => job.stage === "failed").length === 3 &&
        rows.find((job) => job.imageId === p5)?.stage === "completed" &&
        !runner.cooldownOf(user.id) &&
        started.length === 4,
      rows.map((job) => `${seqOf.get(job.imageId)}:${job.stage}`).join(" "),
    );
  }

  // 10. Orphans and heartbeats.
  await reset(2);
  {
    const [p1, p2] = [idA(1), idA(3)];
    plans.set(p2, [{ kind: "wait" }]);
    const old = new Date(Date.now() - 10 * 60_000);
    // An orphan: claimed by a process that is gone.
    await db.insert(pageJobs).values({ userId: user.id, seriesId: main1.id, imageId: p1, provider: "ai", requestedPipeline: "ai", stage: "translating", createdAt: old, updatedAt: old });
    await q.enqueuePages({ userId: user.id, seriesId: main1.id, imageIds: [p2] });
    const a = newRunner({ heartbeatStaleMs: 1000 });
    await a.pump();
    await waitFor("p2 running in A", () => gates.has(p2));
    // A ran p2 but its last write is old; A heartbeats it, B (another process) sweeps.
    await db.update(pageJobs).set({ updatedAt: old }).where(eq(pageJobs.imageId, p2));
    await a.heartbeat();
    const b = newRunner({ heartbeatStaleMs: 1000 });
    b.stop(); // B only sweeps here; it must not run the orphan itself.
    await b.sweep();
    const rows = await jobs();
    const orphan = rows.find((job) => job.imageId === p1)!;
    const live = rows.find((job) => job.imageId === p2)!;
    check(
      "an orphaned mid-flight job is requeued",
      orphan.stage === "queued" && orphan.options?.requeues === 1 && /restart/.test(orphan.error || ""),
      `stage ${orphan.stage}, requeues ${orphan.options?.requeues}`,
    );
    check("a heartbeated job is left alone", live.stage === "detecting" && !live.options?.requeues, `stage ${live.stage}`);
    // The concurrency counts A's job even when B runs the pump: 2 - 1 = one slot.
    await db.update(users).set({ settings: { targetLanguage: "English", queue: { concurrency: 1 } } }).where(eq(users.id, user.id));
    const c = newRunner({ heartbeatStaleMs: 1000 });
    await c.pump();
    await sleep(150);
    check("a second runner counts the other runner's job against the concurrency", c.state.running.size === 0);
  }

  // 11. Claims are atomic across runners.
  await reset(2);
  {
    const p1 = idA(1);
    plans.set(p1, [{ kind: "wait" }]);
    await q.enqueuePages({ userId: user.id, seriesId: main1.id, imageIds: [p1] });
    const [jobRow] = await jobs();
    const a = newRunner();
    const b = newRunner();
    await Promise.all([a.pump(), b.pump()]);
    await waitFor("running", () => gates.size === 1);
    await sleep(100);
    const again = await q.claimQueuedJob(jobRow.id);
    check(
      "a second runner cannot claim a job the first one claimed",
      a.state.running.size + b.state.running.size === 1 && started.length === 1 && again === null,
      `A ${a.state.running.size}, B ${b.state.running.size}, started ${started.length}`,
    );
    const [claimed] = await jobs();
    check("a claim counts an attempt", claimed.attempts === 1);
  }

  await reset(2);
  await client.end();
  console.log(`\n${total - failed}/${total} passed`);
  process.exit(failed ? 1 : 0);
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

