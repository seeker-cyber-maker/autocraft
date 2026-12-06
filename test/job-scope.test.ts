// Jobs that share a worker process (src/runner/pool.ts) keep apart what each job's process held for itself: its abort signal,
// log, model-call context, lease counts and child processes. A cancel ends one job only; a job that ignores its stop gets its
// worker restarted, and the other jobs of that worker resume.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

process.env.AUTOCRAFT_EXTRA_STEPS = fileURLToPath(new URL("./runner-steps.ts", import.meta.url));

const { JobEndedError, JobScope, refuseEnded, routeConsoleToJobs } = await import("../src/runner/job-scope.ts");
const { currentJobId, setCallContext } = await import("../src/agents/call.ts");
const { leaseSkips, skipItem } = await import("../src/runner/leases.ts");
const { enqueue, getJob, requestCancel } = await import("../src/runner/jobs.ts");
const { Runner } = await import("../src/runner/runner.ts");
const { WorkerPool } = await import("../src/runner/pool.ts");
const { saveSettings } = await import("../src/data/control/index.ts");

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "job-scope-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));

describe("job scope", () => {
  test("two jobs in one process keep their own call context, counts, log, signal and children; ending one leaves the other running", async () => {
    routeConsoleToJobs();
    const logs = { a: "", b: "" };
    const a = new JobScope(1, (t) => { logs.a += t; });
    const b = new JobScope(2, (t) => { logs.b += t; });
    const kids = { a: spawn("sleep", ["30"]), b: spawn("sleep", ["30"]) };
    kids.a.kill();
    kids.b.kill();
    const seen: Record<string, unknown> = {};
    const run = (s: InstanceType<typeof JobScope>, name: "a" | "b", step: string) => s.run(async () => {
      setCallContext({ jobId: s.jobId, step, stage: 1, cancelled: async () => false });
      kids[name] = spawn("sleep", ["30"]);
      await sleep(20);
      skipItem(`key-${name}`, () => {}, "held");
      if (name === "b") skipItem("key-b2", () => {}, "held");
      console.log(`line of ${name}`);
      await sleep(20);
      seen[name] = { job: currentJobId(), skips: leaseSkips() };
    });
    await Promise.all([run(a, "a", "x"), run(b, "b", "y")]);
    assert.deepEqual(seen, { a: { job: 1, skips: 1 }, b: { job: 2, skips: 2 } });
    assert.equal(currentJobId(), null, "outside a job there is no call context");
    assert.match(logs.a, /line of a/);
    assert.doesNotMatch(logs.a, /line of b/);
    assert.match(logs.b, /line of b/);

    const aExit = new Promise((r) => kids.a.once("exit", r));
    a.end({ cut: true });
    assert.equal(a.signal.aborted, true);
    assert.equal(b.signal.aborted, false);
    assert.throws(() => a.run(() => refuseEnded()), JobEndedError);
    assert.doesNotThrow(() => b.run(() => refuseEnded()));
    await aExit;
    assert.equal(kids.b.exitCode, null, "the other job's child still runs");
    assert.equal(kids.b.signalCode, null);
    b.end({ cut: true });
  });
});

describe("worker pool", () => {
  const dbFile = join(dir, "pool.db");
  const lines: string[] = [];
  let db: Awaited<ReturnType<typeof connectDb>>;
  let runner: InstanceType<typeof Runner>;

  async function until(cond: () => Promise<boolean>, ms = 90_000): Promise<void> {
    const end = Date.now() + ms;
    while (!await cond()) {
      if (Date.now() > end) throw new Error(`timed out; runner log:\n${lines.join("\n")}`);
      await runner.tick();
      await sleep(50);
    }
  }
  const job = async (id: number) => await getJob(db, id);
  const resumes = async (id: number) => Number((await db.get(db.k.selectFrom("jobs").select("resumes").where("id", "=", id)))?.resumes ?? 0);
  const pidOf = (id: number) => runner.running.get(id)?.proc.pid;

  after(async () => {
    await runner?.stop();
    await db?.close();
  });

  test("a cancel stops one pooled job; one that ignores its stop gets its worker restarted and the other job resumes", async () => {
    db ??= await connectDb(dbFile);
    await db.run(db.k.insertInto("tracked_repos").values({ name: "app", pipeline: 1 }).onConflict((oc) => oc.doNothing()));
    await putRepos(db, { name: "app" });
    await saveSettings(db, [{ key: "runner_pool_steps", value: "all" }], "test");
    runner = new Runner({ db, dbTarget: dbFile, logs: join(dir, "logs"), killAfterMs: 5000, workers: 1, log: (l) => lines.push(l), detect: async () => ({ proposals: [], logs: [] }) });

    const sibling = (await enqueue(db, "test-other", { ms: 600_000 }, "boss")).id;
    const repo = (await enqueue(db, "test-repo", { repo: "app", ms: 600_000 }, "boss")).id;
    await until(async () => (await job(sibling)).state === "running" && (await job(repo)).state === "running");
    const first = pidOf(sibling);
    assert.ok(first);
    assert.equal(pidOf(repo), first, "both jobs run in the one worker");
    assert.ok(lines.some((l) => l.includes(`job ${sibling}: started (worker pool`)), lines.join("\n"));

    await requestCancel(db, repo, "boss");
    await until(async () => (await job(repo)).state === "cancelled");
    assert.equal((await job(sibling)).state, "running", `the other job runs on; runner log:\n${lines.join("\n")}`);
    assert.equal(pidOf(sibling), first);

    const spin = (await enqueue(db, "test-spin", {}, "boss")).id;
    await until(async () => (await job(spin)).progress === "blocking");
    assert.equal(pidOf(spin), first);
    await requestCancel(db, spin, "boss");
    await until(async () => (await job(spin)).state === "cancelled");
    assert.ok(lines.some((l) => /worker 0 .* restarts: job \d+ did not stop/.test(l)), lines.join("\n"));
    // The sibling resumed after the restart, under its id, in a new worker.
    await until(async () => (await job(sibling)).state === "running" && await resumes(sibling) >= 1 && pidOf(sibling) !== undefined && pidOf(sibling) !== first);
    assert.notEqual(pidOf(sibling), first);
    await requestCancel(db, sibling, "boss");
    await until(async () => (await job(sibling)).state === "cancelled");
  });

  test("a pooled job stopped while its worker still starts ends at once", async () => {
    db ??= await connectDb(dbFile);
    mkdirSync(join(dir, "logs"), { recursive: true });
    const pool = new WorkerPool({ db, dbTarget: dbFile, logs: join(dir, "logs"), killAfterMs: 5000, forward: false, log: () => {}, size: 1 });
    const ends: unknown[] = [];
    assert.ok(pool.start(1000, join(dir, "logs", "job-1000.log"), 0, (e) => ends.push(e))?.pid);
    pool.stop(1000);
    assert.deepEqual(ends, [{ code: 143, signal: null, spawnError: null, graceful: false }], "it ends as a stopped job, before its worker is ready");
    await pool.close();
  });
});
