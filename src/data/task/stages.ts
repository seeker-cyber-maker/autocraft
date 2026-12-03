// A task run's journal (task_run_stages, src/task/journal.ts): the stages the run began, each with what it began with and, once
// it ended, its result. Each write is one statement on the run's own rows, run as a row write (src/db/rows.ts). The JSON travels
// as a bound parameter.
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import { atomically, retryRows } from "../../db/rows.ts";

/** A journal row: what the stage began with, and its result once it ended (null while it is open). */
export type StageRow<D, R> = { stage: string; data: D; result: R | null; startedAt: string; endedAt: string | null };

/** Records that run `runId` begins `stage` with `data`; a row the stage had (begun again after its result was lost) is replaced. 1 statement. */
export async function beginStage(db: Db, runId: number, stage: string, data: unknown, at: string): Promise<void> {
  const q = queryDb(db);
  const text = JSON.stringify(data);
  await retryRows(db, () => atomically(db, 1, async () => await q.run(q.k.insertInto("main.task_run_stages")
    .values({ run_id: runId, stage, data: text, result: null, started_at: at, ended_at: null })
    .onConflict((oc) => oc.columns(["run_id", "stage"]).doUpdateSet({ data: text, result: null, started_at: at, ended_at: null })))));
}

/** Records the result of `stage` of run `runId`. 1 statement. */
export async function endStage(db: Db, runId: number, stage: string, result: unknown, at: string): Promise<void> {
  const q = queryDb(db);
  await retryRows(db, () => atomically(db, 1, async () => await q.run(q.k.updateTable("main.task_run_stages")
    .set({ result: JSON.stringify(result), ended_at: at }).where("run_id", "=", runId).where("stage", "=", stage))));
}

/** `stage` of run `runId` as the journal has it, or null. 1 statement. */
export async function loadStage<D, R>(db: Db, runId: number, stage: string): Promise<StageRow<D, R> | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("main.task_run_stages").select(["stage", "data", "result", "started_at", "ended_at"]).where("run_id", "=", runId).where("stage", "=", stage));
  if (!r) return null;
  try {
    return { stage: r.stage, data: JSON.parse(r.data) as D, result: r.result === null ? null : JSON.parse(r.result) as R, startedAt: r.started_at, endedAt: r.ended_at };
  } catch {
    return null;
  }
}

/** Records `data` as what `stage` of run `runId` begins with, for a stage still open. 1 statement. */
export async function restartStage(db: Db, runId: number, stage: string, data: unknown): Promise<void> {
  const q = queryDb(db);
  const text = JSON.stringify(data);
  await retryRows(db, () => atomically(db, 1, async () => await q.run(q.k.updateTable("main.task_run_stages")
    .set({ data: text }).where("run_id", "=", runId).where("stage", "=", stage).where("ended_at", "is", null))));
}

/** How long a stage row of an ended or missing run stays when endRun did not delete it. */
export const STAGE_KEEP_MS = 7 * 24 * 3600_000;

/**
 * Deletes the journal rows a run left behind (the sweep; endRun deletes a run's rows): those older than STAGE_KEEP_MS whose run
 * ended or is gone. A live run's rows stay. Returns how many. 1 statement.
 */
export async function pruneStages(db: Db, now: string): Promise<number> {
  const q = queryDb(db);
  const before = new Date(Date.parse(now) - STAGE_KEEP_MS).toISOString();
  return Number((await retryRows(db, () => atomically(db, 1, async () => await q.run(q.k.deleteFrom("main.task_run_stages as s").where("s.started_at", "<", before)
    .where((eb) => eb.not(eb.exists(eb.selectFrom("main.task_runs as r").select("r.id").whereRef("r.id", "=", "s.run_id").where("r.ended_at", "is", null)))))))).changes);
}
