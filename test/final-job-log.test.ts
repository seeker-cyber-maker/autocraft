// Finished jobs release their slot even when the last log copy fails; a later runner pass must still store that tail.
// The log text and injected database errors are original test fixtures; real children and workers run local test steps.
import assert from "node:assert/strict";
import childProcess, { type SpawnOptions } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

process.env.AUTOCRAFT_EXTRA_STEPS = fileURLToPath(new URL("./runner-steps.ts", import.meta.url));

const { enqueue, getJob } = await import("../src/runner/jobs.ts");
const { Runner } = await import("../src/runner/runner.ts");
const { storedLogTail } = await import("../src/runner/job-log.ts");
const { DB_LOST_EXIT } = await import("../src/runner/lifecycle.ts");
const { saveSettings } = await import("../src/data/control/settings.ts");

async function setup(t: TestContext, pooled = false) {
  const dir = mkdtempSync(join(SCRATCH, "final-job-log-"));
  const dbFile = join(dir, "jobs.db");
  const db = await connectDb(dbFile);
  await db.run(db.k.insertInto("tracked_repos").values({ name: "app", pipeline: 1 }));
  await putRepos(db, { name: "app" });
  if (pooled) await saveSettings(db, [{ key: "runner_pool_steps", value: "test-echo,test-other" }], "test");
  const logs = join(dir, "logs");
  const lines: string[] = [];
  let onLog = (_line: string): void => {};
  const runner = new Runner({
    db, dbTarget: dbFile, logs, maxJobs: 1, workers: 1, log: (line) => { lines.push(line); onLog(line); },
    detect: async () => ({ proposals: [], logs: [] }),
  });
  t.after(async () => {
    t.mock.restoreAll();
    await runner.stop();
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    db, runner, lines,
    onLog: (fn: (line: string) => void) => { onLog = fn; },
    path: (id: number) => join(logs, `job-${id}.log`),
    text: async (id: number) => (await storedLogTail(db, id, 1 << 20))?.log ?? "",
  };
}

for (const pooled of [false, true]) test(`a completed ${pooled ? "pooled " : ""}job's failed final log copy is retried with its unterminated tail and does not occupy a job slot`, { timeout: 60_000 }, async (t) => {
  const w = await setup(t, pooled);
  const first = await enqueue(w.db, "test-echo", { n: 7 }, "boss");
  const tail = "final result without a newline";
  let ended = false, refused = 0;
  const starts: { pid: number | undefined; pooled: boolean }[] = [];
  w.onLog((line) => {
    const started = /^job (\d+): started /.exec(line);
    if (started) {
      const proc = w.runner.running.get(Number(started[1]))?.proc;
      if (proc) starts.push({ pid: proc.pid, pooled: proc.pooled });
    }
    if (line === `job ${first.id}: done`) {
      ended = true;
      appendFileSync(w.path(first.id), tail);
    }
  });
  const run = w.db.run.bind(w.db);
  t.mock.method(w.db, "run", async (q: Parameters<typeof w.db.run>[0]) => {
    if (ended && !refused && /^insert into "job_log_chunks"/i.test(q.compile().sql)) {
      refused++;
      throw new Error("final log store temporarily unavailable");
    }
    return await run(q);
  });

  await w.runner.tick();
  await w.runner.idle();
  assert.equal((await getJob(w.db, first.id)).state, "done");
  assert.equal(refused, 1, "the final copy reached the failing database write");
  assert.equal(w.runner.running.size, 0, "the completed process releases its slot despite the log failure");
  assert.ok(!(await w.text(first.id)).includes(tail));

  const second = await enqueue(w.db, "test-other", { ms: 0 }, "boss");
  await w.runner.tick();
  await w.runner.idle();
  assert.equal((await getJob(w.db, second.id)).state, "done", "another job can use the released capacity");
  assert.equal(starts.length, 2);
  assert.ok(starts.every((s) => s.pooled === pooled && s.pid !== undefined), "both jobs use the selected execution path");
  if (pooled) {
    assert.equal(starts[0]!.pid, starts[1]!.pid, "the same live worker accepts another job after the failed final copy");
    assert.doesNotThrow(() => process.kill(starts[1]!.pid!, 0), "the reused pool worker remains live after both jobs finish");
  }
  const copied = await w.text(first.id);
  assert.ok(copied.endsWith(tail), `a later pass must store the final partial line; got ${JSON.stringify(copied)}`);
  assert.equal(copied.split(tail).length - 1, 1);
  await w.runner.tick();
  assert.equal(await w.text(first.id), copied, "another pass does not store the tail twice");
});

test("repeated final-copy failures retain the finished job's log while other jobs can finish", { timeout: 60_000 }, async (t) => {
  const w = await setup(t);
  const first = await enqueue(w.db, "test-echo", {}, "boss");
  const tail = "retained final result, still without a newline";
  w.onLog((line) => {
    if (line === `job ${first.id}: done`) appendFileSync(w.path(first.id), tail);
  });
  let unavailable = true, refused = 0;
  const run = w.db.run.bind(w.db);
  t.mock.method(w.db, "run", async (q: Parameters<typeof w.db.run>[0]) => {
    const compiled = q.compile();
    if (unavailable && /^insert into "job_log_chunks"/i.test(compiled.sql) && compiled.parameters.some((p) => typeof p === "string" && p.includes(tail))) {
      refused++;
      throw new Error("this final log write is still unavailable");
    }
    return await run(q);
  });
  await w.runner.tick();
  await w.runner.idle();
  assert.ok(refused > 0);
  const beforeRetry = refused;
  await w.runner.tick();
  assert.ok(refused > beforeRetry, "another pass retries the finished job's log");
  assert.ok(!(await w.text(first.id)).includes(tail));

  const other = await enqueue(w.db, "test-other", { ms: 0 }, "boss");
  await w.runner.tick();
  await w.runner.idle();
  assert.equal((await getJob(w.db, first.id)).state, "done");
  assert.equal((await getJob(w.db, other.id)).state, "done");
  assert.equal(w.runner.running.size, 0);
  assert.ok(!(await w.text(first.id)).includes(tail));

  unavailable = false;
  await w.runner.tick();
  const copied = await w.text(first.id);
  assert.ok(copied.endsWith(tail), "the tail remains recoverable after more than one failed retry");
  assert.equal(copied.split(tail).length - 1, 1);
  await w.runner.tick();
  assert.equal(await w.text(first.id), copied);
});

test("a successful final copy stores the last partial line before idle and is not repeated", { timeout: 60_000 }, async (t) => {
  const w = await setup(t);
  const job = await enqueue(w.db, "test-other", { ms: 0 }, "boss");
  const tail = "clean final partial line";
  w.onLog((line) => {
    if (line === `job ${job.id}: done`) appendFileSync(w.path(job.id), tail);
  });
  await w.runner.tick();
  await w.runner.idle();
  const copied = await w.text(job.id);
  assert.ok(copied.endsWith(tail));
  assert.equal((await getJob(w.db, job.id)).state, "done");
  assert.equal(w.runner.running.size, 0);
  await w.runner.tick();
  assert.equal(await w.text(job.id), copied);
});

test("stopping a runner finishes even if an ended job's final log still cannot be stored", { timeout: 60_000 }, async (t) => {
  const w = await setup(t);
  const job = await enqueue(w.db, "test-other", { ms: 0 }, "boss");
  const tail = "unavailable final log at shutdown";
  w.onLog((line) => {
    if (line === `job ${job.id}: done`) appendFileSync(w.path(job.id), tail);
  });
  let refused = 0;
  const run = w.db.run.bind(w.db);
  t.mock.method(w.db, "run", async (q: Parameters<typeof w.db.run>[0]) => {
    const compiled = q.compile();
    if (/^insert into "job_log_chunks"/i.test(compiled.sql) && compiled.parameters.some((p) => typeof p === "string" && p.includes(tail))) {
      refused++;
      throw new Error("final log storage is unavailable during shutdown");
    }
    return await run(q);
  });
  await w.runner.tick();
  await w.runner.idle();
  assert.ok(refused > 0);
  await w.runner.stop();
  assert.equal(w.runner.running.size, 0);
  assert.equal((await getJob(w.db, job.id)).state, "done");
  assert.ok(!(await w.text(job.id)).includes(tail));
});

test("a job resumed in the same runner does not reuse a stale log cursor while its earlier final copy is delayed", { timeout: 60_000 }, async (t) => {
  const w = await setup(t);
  const job = await enqueue(w.db, "test-other", { ms: 0 }, "boss");
  const firstLine = "output from the first attempt\n";
  const secondLine = "output from the resumed attempt\n";
  const tail = "resumed attempt's final partial line";
  let attempts = 0;
  let resumed!: () => void;
  const resumeStarted = new Promise<void>((resolve) => { resumed = resolve; });
  t.signal.addEventListener("abort", resumed, { once: true });
  const spawn = childProcess.spawn;
  const isArgs = (value: readonly string[] | SpawnOptions): value is readonly string[] => Array.isArray(value);
  // Only the job entrypoint is replaced. Both attempts are real processes with the runner's real log descriptors;
  // the first reports the existing connection-lost exit code, so endJob performs the actual same-id requeue.
  const replaced = t.mock.method(childProcess, "spawn", (command: string, args: readonly string[] | SpawnOptions = [], options: SpawnOptions = {}) => {
    if (!isArgs(args)) return spawn(command, args);
    if (command === process.execPath && args[1] === "runner" && args[2] === "exec" && args[3] === String(job.id)) {
      attempts++;
      const text = attempts === 1 ? firstLine : secondLine;
      const code = attempts === 1 ? DB_LOST_EXIT : 0;
      const child = spawn(command, ["-e", `process.stdout.write(${JSON.stringify(text)}); process.exitCode = ${code};`], options);
      if (attempts > 1) resumed();
      return child;
    }
    return spawn(command, args, options);
  });
  syncBuiltinESMExports();
  t.after(() => { replaced.mock.restore(); syncBuiltinESMExports(); });
  w.onLog((line) => {
    if (line === `job ${job.id}: done`) appendFileSync(w.path(job.id), tail);
  });
  let writes = 0;
  const run = w.db.run.bind(w.db);
  t.mock.method(w.db, "run", async (q: Parameters<typeof w.db.run>[0]) => {
    const compiled = q.compile();
    if (/^insert into "job_log_chunks"/i.test(compiled.sql) && compiled.parameters.some((p) => typeof p === "string" && p.includes(firstLine))) {
      writes++;
      if (writes === 1) throw new Error("the first attempt's final log write failed");
      // The resumed child starts using the pass's earlier database snapshot before this old chunk is committed.
      // A retry may instead combine both attempts into one chunk; that is also correct if no bytes are repeated.
      if (writes === 2) await resumeStarted;
    }
    return await run(q);
  });

  await w.runner.tick();
  await w.runner.idle();
  assert.equal((await getJob(w.db, job.id)).state, "queued", "the connection-lost result queues the same job to resume");
  assert.equal(attempts, 1);
  assert.equal(writes, 1, "the first attempt's final chunk failed before it could advance the stored cursor");

  await w.runner.tick();
  await w.runner.idle();
  assert.equal((await getJob(w.db, job.id)).state, "done");
  assert.equal(attempts, 2);
  const copied = await w.text(job.id);
  assert.equal(copied.split(firstLine).length - 1, 1, "the earlier attempt is stored once");
  assert.equal(copied.split(secondLine).length - 1, 1, "the resumed attempt is stored once");
  assert.ok(copied.endsWith(tail), "the resumed attempt keeps final-copy semantics");
  const chunks = await w.db.all(w.db.k.selectFrom("job_log_chunks").select(["start", "next_start"]).where("job_id", "=", job.id).orderBy("seq"));
  for (let i = 1; i < chunks.length; i++) assert.equal(chunks[i]!.start, chunks[i - 1]!.next_start, "resuming neither repeats nor omits a byte range");
  await w.runner.tick();
  assert.equal(await w.text(job.id), copied);
});
