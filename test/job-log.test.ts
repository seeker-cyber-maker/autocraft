// Job logs stored in the database: the copy keeps the end of a long log within the cap, and the job page reads it when
// the log file is not on this disk (a dashboard that does not share the runner's).
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { copyLogs, JOB_LOG_KEEP_BYTES, JOB_LOG_KEEP_MS, JobLogCopy, pruneJobLogs } from "../src/runner/job-log.ts";
import { jobDetail } from "../src/runner/jobs.ts";
import { isFenced } from "../src/db/fence.ts";
import { outsideJob } from "../src/runner/job-scope.ts";

test("a long job log keeps its end within the cap, and the job page reads it without the file", async () => {
  const dir = mkdtempSync(join(SCRATCH, "job-log-"));
  const db = await connectDb(join(dir, "jobs.db"));
  try {
    const path = join(dir, "job.log");
    const t = new Date().toISOString();
    const id = Number((await db.get(db.k.insertInto("jobs").values({ step: "test-echo", params: "{}", requested_by: "boss", requested_at: t, state: "running", started_at: t, log_path: path })
      .returning("id")))!.id);
    const copy = JobLogCopy.open(id, path);
    const line = (i: number) => `line ${i} ${"x".repeat(1000)}\n`;
    let n = 0;
    for (let batch = 0; batch < 20; batch++) {
      for (let i = 0; i < 30; i++) appendFileSync(path, line(n++));
      await copyLogs(db, [copy], true);
    }
    appendFileSync(path, "the last line, unfinished");
    await copyLogs(db, [copy], true);

    const chunks = await db.all(db.k.selectFrom("job_log_chunks").select("chunk").where("job_id", "=", id));
    const stored = chunks.reduce((a, c) => a + Buffer.byteLength(c.chunk), 0);
    assert.ok(n * 1000 > 2 * JOB_LOG_KEEP_BYTES, "the log is longer than the cap");
    assert.ok(stored < 2 * JOB_LOG_KEEP_BYTES, `kept ${stored} bytes`);

    rmSync(path);
    const j = await jobDetail(db, id);
    assert.ok(j.log!.endsWith("the last line, unfinished"), j.log!.slice(-80));
    assert.ok(j.log!.includes(`line ${n - 1} `));
    assert.match(j.log!, /^line \d+ /, "the shown text starts at a whole line");
    assert.equal(j.logTruncated, true);
    // Stored chunks go after 90 days, while the job row stays.
    assert.equal(await pruneJobLogs(db, Date.now()), 0);
    assert.equal(await pruneJobLogs(db, Date.now() + JOB_LOG_KEEP_MS + 60_000), chunks.length);
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a log chunk with a NUL byte is copied without it, and the next chunk still starts at the right offset", async () => {
  const dir = mkdtempSync(join(SCRATCH, "job-log-"));
  const db = await connectDb(join(dir, "jobs.db"));
  try {
    const path = join(dir, "job.log");
    const t = new Date().toISOString();
    const id = Number((await db.get(db.k.insertInto("jobs").values({ step: "test-echo", params: "{}", requested_by: "boss", requested_at: t, state: "running", started_at: t, log_path: path })
      .returning("id")))!.id);
    const copy = JobLogCopy.open(id, path);
    appendFileSync(path, "a\u0000b\u0007c\td\n");
    await copyLogs(db, [copy], true);
    appendFileSync(path, "second\n");
    await copyLogs(db, [copy], true);
    const rows = await db.all(db.k.selectFrom("job_log_chunks").select(["chunk", "start", "next_start"]).where("job_id", "=", id).orderBy("seq"));
    assert.equal(rows[0]!.chunk, "abc\td\n");
    assert.equal(Number(rows[1]!.start), Number(rows[0]!.next_start));
    assert.equal(rows[1]!.chunk, "second\n");
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a final log copy fences both inserts and pruning, keeping an insert committed before the claim changed", async (t) => {
  const dir = mkdtempSync(join(SCRATCH, "job-log-fence-"));
  const db = await connectDb(join(dir, "jobs.db"));
  try {
    const path = join(dir, "job.log");
    const at = new Date().toISOString();
    const id = Number((await db.get(db.k.insertInto("jobs").values({ step: "test-echo", params: "{}", requested_by: "boss", requested_at: at, state: "queued", log_path: path, hold_epoch: 1 })
      .returning("id")))!.id);
    const copy = JobLogCopy.open(id, path);
    const hold = { id, holder: "first-host", epoch: 1 };
    const first = "earlier line\n".repeat(18_000), second = "later line\n".repeat(12_000);
    appendFileSync(path, first);
    await copyLogs(db, [copy], true, hold);
    let moved = false, staleInserts = 0, staleDeletes = 0;
    const run = db.run.bind(db);
    t.mock.method(db, "run", async (q: Parameters<typeof db.run>[0]) => {
      const compiled = q.compile();
      if (moved && /^insert into "job_log_chunks"/i.test(compiled.sql)) staleInserts++;
      if (moved && /^delete from "job_log_chunks"/i.test(compiled.sql)) staleDeletes++;
      const result = await run(q);
      if (/^insert into "job_log_chunks"/i.test(compiled.sql) && compiled.parameters.includes(second)) {
        // The INSERT has committed before a new claim arrives, but its cap prune has not started yet.
        db.afterCommit(() => outsideJob(async () => {
          await run(db.k.updateTable("jobs").set({ hold_epoch: 2, held_by: "second-host" }).where("id", "=", id));
          moved = true;
        }));
      }
      return result;
    });
    appendFileSync(path, second);
    await assert.rejects(copyLogs(db, [copy], true, hold), isFenced);
    assert.ok(moved, "ownership moved after the insert committed and before pruning");
    const rows = await db.all(db.k.selectFrom("job_log_chunks").select(["seq", "chunk"]).where("job_id", "=", id).orderBy("seq"));
    assert.deepEqual(rows.map((r) => r.chunk), [first, second], "the failed prune does not roll back the committed tail");
    assert.equal(staleDeletes, 0, "the older claim cannot prune a newer owner's log");

    appendFileSync(path, "a stale owner's later output");
    await assert.rejects(copyLogs(db, [copy], true, hold), isFenced);
    assert.equal(staleInserts, 0, "the older claim cannot insert another chunk");
    assert.deepEqual(await db.all(db.k.selectFrom("job_log_chunks").select(["seq", "chunk"]).where("job_id", "=", id).orderBy("seq")), rows);
  } finally {
    t.mock.restoreAll();
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
