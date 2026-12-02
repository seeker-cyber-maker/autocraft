// Parked jobs (state `waiting`, src/runner/park.ts): the park, the wakes and the rollback (M07 jobs).
import { sql, type Compilable, type RawBuilder } from "kysely";
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import { atomically } from "../../db/rows.ts";
import { JOBS_DOMAIN } from "../../db/domains.ts";
import * as kx from "../../db/kx.ts";
import { TERMINAL } from "../build/types.ts";
import { STARTING } from "../build/workspaces.ts";
import { releaseLeases } from "./leases.ts";
import { jobsWrite } from "./queue.ts";
import type { JobRow } from "./types.ts";

/** A wake key: a class and an id (`call:5`, `workspace:7`, `task:9`, `build:3`). */
const KEY = /^[a-z]+:\d+$/;

/** The wake keys of the events parked jobs wait for. */
export const wakeKey = {
  /** A model call that ended, was given back or went back to the queue (not its lease: a running call needs nothing of its job). */
  call: (id: number | string): string => `call:${id}`,
  /** A workspace that left its start: ready, parked, ended or failed. */
  workspace: (id: number | string): string => `workspace:${id}`,
  /** A task that stopped running (cancelled, superseded, ended). */
  task: (id: number | string): string => `task:${id}`,
  /** A build task that ended: done, failed, cancelled or lost. */
  build: (id: number | string): string => `build:${id}`,
};

/** The keys as jobs.wake_key holds them: each between bars, so one LIKE finds a key. */
export function wakeKeyText(keys: readonly string[]): string {
  for (const k of keys) if (!KEY.test(k)) throw new Error(`jobs: "${k}" is not a wake key`);
  return `|${[...new Set(keys)].join("|")}|`;
}

/** The keys of a stored wake_key. */
export const wakeKeysOf = (text: string | null): string[] => (text ?? "").split("|").filter((k) => k !== "");

const WOKEN = { state: "queued", wake_key: null, wake_at: null } as const;

/**
 * The rows a park's wait is on (src/runner/park.ts): its named calls, workspaces, tasks and build tasks, and `since`, when the
 * job's run began (ms): a call of the job that ended unread after it may be one a parallel wait parked on.
 */
export type ParkWait = { calls: readonly number[]; workspaces: readonly number[]; tasks: readonly number[]; builds: readonly number[]; since?: number };

/**
 * Parks running job `id`: `waiting` with its wake keys and `wakeAt`, one more wait and one more resume (its next run is a resumed
 * run: it adopts the calls this run left, src/runner/resuming.ts), its process and work leases given up. The look comes first in
 * the same transaction and reads (Postgres: locks for share) the rows the wait is on: whether the wait already ended (a named
 * call no longer open, a workspace no longer starting, a task no longer running, a build task that ended, or a call of the job
 * that ended unread since `wait.since`: an event came before the park could see it), and the job's calls still open, whose keys
 * join `keys`. A wait that ended sends the job straight back to `queued`. An event's wake updates the same row before it wakes
 * (wakeJobs in its transaction), so it either waits for this transaction and then finds the job `waiting`, or ends before it
 * and the look sees it. The calls the job waits for get their caller stamp moved to `wakeAt`, so Task Runners keep taking them
 * while nobody polls, and a call put back in the queue while the job sleeps stays offered until the woken job polls it again.
 * Null, and nothing written, when the job no longer runs, or a cancel or a stop at its deadline was asked.
 * On Postgres all of it is one statement, sent with BEGIN and COMMIT in one round trip (parkStatement); SQLite runs `look`
 * (the same reads) and the writes in turn.
 */
export async function parkJob(db: Db, id: number, o: {
  wakeAt: number; keys: readonly string[]; wait: ParkWait;
  look: () => Promise<{ ready: boolean; keys: readonly string[]; calls: number[] }>; stampCalls?: (ids: number[], atMs: number) => Promise<void>;
}): Promise<"waiting" | "queued" | null> {
  const q = queryDb(db);
  if (db.dialect === "postgres") {
    const stmt = parkStatement(db, id, o);
    // Inside an open write the park joins it, which commits later.
    const rows = db.inTransaction("write") ? await jobsWrite(db, async () => (await q.batch([stmt]))[0]!.rows) : (await q.batch([stmt], { locks: [JOBS_DOMAIN] }))[0]!.rows;
    const state = rows[0]?.state;
    return state === "waiting" || state === "queued" ? state : null;
  }
  return await jobsWrite(db, async () => {
    const { ready, keys, calls } = await o.look();
    const text = wakeKeyText(keys);
    const parked = !!await q.get(q.k.updateTable("jobs").set((eb) => ({
      ...(ready ? WOKEN : { state: "waiting", wake_key: text, wake_at: new Date(o.wakeAt).toISOString() }),
      waits: eb("waits", "+", 1), resumes: eb("resumes", "+", 1), pid: null, progress: null,
    })).where("id", "=", id).where("state", "=", "running").where("cancel_requested_at", "is", null).where("error", "is", null)
      .returning("state"));
    if (!parked) return null;
    await releaseLeases(db, { jobIds: [id] });
    if (!ready && calls.length > 0 && o.stampCalls) await o.stampCalls(calls, o.wakeAt);
    return ready ? "queued" : "waiting";
  });
}

const OPEN_CALL = sql.join(["queued", "leased"].map((s) => sql.lit(s)));
const lits = (states: readonly string[]): RawBuilder<unknown> => sql.join(states.map((s) => sql.lit(s)));

/**
 * The park as one Postgres statement: CTEs that read the wait's rows for share, the look over them (`ready`, and the keys of the
 * job's open calls besides the named ones), the job's update, the release of its work leases once it parked, and the caller
 * stamp of its calls once it waits. It returns the job's new state, or no row when it did not park. The values are ids,
 * numbers, a time and the wake keys (wakeKeyText checks them), so a batch may write them in.
 */
function parkStatement(db: Db, id: number, o: { wakeAt: number; keys: readonly string[]; wait: ParkWait }): Compilable<{ state: string }> {
  const q = queryDb(db);
  const T = (name: string) => sql.table(name);
  const w = o.wait;
  const inList = (list: readonly number[], not = false) => kx.inList(db, "id", [...list], "bigint", not);
  // The job's calls, read once and locked: its open ones, and (with `since`) those that ended unread since its run began, as
  // callsEndedSince counts them. A call that ends while the park waits for its lock is read as it is after that end, so its end
  // either makes the park ready or the call stays among the wake keys.
  const endedUnread = w.since === undefined ? sql`` : sql` OR (ended_at >= ${sql.lit(w.since)} AND state IN ('done', 'failed') AND consumed_at IS NULL)`;
  const ctes: RawBuilder<unknown>[] = [
    sql`mine AS (SELECT id, state FROM ${T("main.remote_calls")} WHERE job_id = ${sql.lit(id)} AND (state IN (${OPEN_CALL})${endedUnread}) FOR SHARE)`,
    sql`own AS (SELECT id FROM mine WHERE state IN (${OPEN_CALL}))`,
  ];
  const ended: RawBuilder<unknown>[] = [];
  // Each wait's rows, locked for share, and its end: fewer of them still waiting than it named.
  const rows = (name: string, table: string, list: readonly number[], waiting: RawBuilder<unknown>): void => {
    if (!list.length) return;
    ctes.push(sql`${sql.raw(name)} AS (SELECT id, state FROM ${T(table)} WHERE ${inList(list)} FOR SHARE)`);
    ended.push(sql`(SELECT count(*) FROM ${sql.raw(name)} WHERE ${waiting}) < ${sql.lit(list.length)}`);
  };
  rows("named", "main.remote_calls", w.calls, sql`state IN (${OPEN_CALL})`);
  rows("ws", "main.workspaces", w.workspaces, sql`state IN (${lits(STARTING)})`);
  rows("tk", "main.tasks", w.tasks, sql`state = 'running'`);
  rows("bt", "build_tasks", w.builds, sql`state NOT IN (${lits(TERMINAL)})`);
  if (w.since !== undefined) ended.push(sql`EXISTS (SELECT 1 FROM mine WHERE state IN ('done', 'failed'))`);
  const others = w.calls.length ? sql`WHERE ${inList(w.calls, true)}` : sql``;
  ctes.push(sql`look AS (SELECT ${ended.length ? sql.join(ended, sql` OR `) : sql`false`} AS ready,
    (SELECT string_agg('call:' || id, '|' ORDER BY id) FROM own ${others}) AS more)`);
  ctes.push(sql`parked AS (UPDATE ${T("jobs")} AS j SET
    state = CASE WHEN look.ready THEN 'queued' ELSE 'waiting' END,
    wake_key = CASE WHEN look.ready THEN NULL ELSE ${wakeKeyText(o.keys)} || coalesce(look.more || '|', '') END,
    wake_at = CASE WHEN look.ready THEN NULL ELSE ${new Date(o.wakeAt).toISOString()} END,
    waits = j.waits + 1, resumes = j.resumes + 1, pid = NULL, progress = NULL
    FROM look WHERE j.id = ${sql.lit(id)} AND j.state = 'running' AND j.cancel_requested_at IS NULL AND j.error IS NULL RETURNING j.state)`);
  ctes.push(sql`released AS (DELETE FROM ${T("work_leases")} WHERE job_id = ${sql.lit(id)} AND EXISTS (SELECT 1 FROM parked) RETURNING key)`);
  const named = w.calls.length ? sql` OR ${inList(w.calls)}` : sql``;
  ctes.push(sql`stamped AS (UPDATE ${T("main.remote_calls")} SET seen_at = ${sql.lit(o.wakeAt)}
    WHERE (id IN (SELECT id FROM own)${named}) AND EXISTS (SELECT 1 FROM parked WHERE state = 'waiting') RETURNING id)`);
  const stmt = sql<{ state: string }>`WITH ${sql.join(ctes)} SELECT state FROM parked`;
  return { compile: () => stmt.compile(q.k) };
}

/**
 * Wakes the parked jobs that wait for any of `keys`: back to `queued`, where the runner starts them as resumed jobs. Called inside
 * the transaction that made the event (a call ended or requeued, a workspace ready, a task stopped), after its write to the row the
 * key names, or right after that write commits (a build task's end, src/data/build/ended.ts): a park reads the row for share, so
 * the end either waits for the park and then wakes it, or commits first and the park's look sees it. Only row locks: a wake moves no job to running, and a parked job already counts as live for every enqueue rule.
 */
export async function wakeJobs(db: Db, keys: readonly string[]): Promise<number> {
  const list = [...new Set(keys)].filter((k) => KEY.test(k));
  if (!list.length) return 0;
  const q = queryDb(db);
  const parts = kx.batches(list.map((key) => ({ key })));
  return await atomically(db, parts.length, async () => {
    let n = 0;
    for (const part of parts) {
      n += Number((await q.run(q.k.updateTable("jobs").set(WOKEN).where("state", "=", "waiting")
        .where((eb) => eb.or(part.map((p) => kx.like(db, "wake_key", eb.val(`%|${p.key}|%`))))))).changes);
    }
    return n;
  });
}

/** Wakes the parked jobs whose `wake_at` has come (the runner tick), or with `all` every parked job (`runner unpark`); returns their ids. */
export async function wakeDue(db: Db, o: { now: string } | { all: true }): Promise<number[]> {
  const q = queryDb(db);
  const [r] = await q.batch([q.k.updateTable("jobs").set(WOKEN).where("state", "=", "waiting")
    .$if("now" in o, (b) => b.where("wake_at", "<=", (o as { now: string }).now)).returning("id")], { rows: true });
  return r!.rows.map((x) => Number(x.id));
}

/** Parked jobs, oldest first: what each waits for and until when. */
export async function loadWaiting(db: Db): Promise<Pick<JobRow, "id" | "step" | "params" | "wake_key" | "wake_at" | "waits">[]> {
  const q = queryDb(db);
  return await q.all(q.k.selectFrom("jobs").select(["id", "step", "params", "wake_key", "wake_at", "waits"]).where("state", "=", "waiting").orderBy("id"));
}
