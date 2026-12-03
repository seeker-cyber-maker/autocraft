// Reads and writes of tasks and task_runs (design 8.1), on SQLite and Postgres. T1.2. Sessions: ./sessions.ts (T1.5).
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { wakeJobs, wakeKey } from "../jobs/index.ts";
import { triesKey, type By, type ItemKey, type RouteRow, type Tries, type TriesKey, type Via } from "../../item/contract.ts";
import { GIVEN_BACK, STOPS_CONTINUED_MAX, type CannotBlock, type GateRecord, type InfraLayer, type RunEnd, type SessionLimit, type Task, type TaskKind, type TaskResult, type TaskRun, type TaskSpec, type TaskState, type TaskTrigger } from "../../task/contract.ts";
import { isStopLayer, STOP_LAYERS, STOPPED_LAYERS, stopsOfRuns, wentOnOfLayer, type TaskStops } from "./stops.ts";

const parse = <T>(text: string | null | undefined, fallback: T): T => {
  if (text === null || text === undefined) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
};
const json = (v: unknown): string => JSON.stringify(v);
const keyOf = (i: ItemKey): string => `${i.repo}#${i.number}`;

// ---- tasks

type TaskDbRow = {
  id: number | string; repo: string; number: number | string; kind: string; scope: string | null; pushes: number | string; instruction: string | null;
  trigger: string | null; requested_by: string | null; requested_via: string | null; head_at_start: string | null; state: string; outcome: string | null;
  result: string | null; pushed_head: string | null; tries: number | string; infra_failures: number | string; not_before: string | null;
  session_id: number | string | null; created_at: string; ended_at: string | null;
};
const TASK_COLS = kx.cols("tasks");

/** `requestedBy.at` is the task's creation time: the table keeps no separate request time. */
const taskOf = (r: TaskDbRow): Task => ({
  id: Number(r.id), item: { repo: r.repo, number: Number(r.number) }, kind: r.kind as TaskKind, scope: r.scope as Task["scope"], pushes: Number(r.pushes) === 1,
  instruction: r.instruction, trigger: parse<TaskTrigger>(r.trigger, {}),
  requestedBy: r.requested_by === null ? null : ({ login: r.requested_by, at: r.created_at, via: (r.requested_via ?? "github") as Via } satisfies By),
  headAtStart: r.head_at_start, state: r.state as TaskState, outcome: r.outcome as Task["outcome"], result: parse<TaskResult | null>(r.result, null),
  pushedHead: r.pushed_head, tries: Number(r.tries), infraFailures: Number(r.infra_failures), notBefore: r.not_before,
  sessionId: r.session_id === null ? null : Number(r.session_id), createdAt: r.created_at, endedAt: r.ended_at,
});

/**
 * Inserts a queued task; the unique index refuses a second live pushing task for the item (I10): the insert throws. Callers never
 * rely on the refusal: a person's pushing task behind a live one waits on the row (`ItemRow.requests`, src/commands/apply.ts).
 */
export async function insertTask(db: Db, spec: TaskSpec, at: string): Promise<Task> {
  const q = queryDb(db);
  return db.write(async () => {
    const r = await q.get(q.k.insertInto("main.tasks").values({
      repo: spec.item.repo, number: spec.item.number, kind: spec.kind, scope: spec.scope, pushes: spec.pushes ? 1 : 0, instruction: spec.instruction,
      trigger: json(spec.trigger), requested_by: spec.requestedBy?.login ?? null, requested_via: spec.requestedBy?.via ?? null,
      head_at_start: spec.headAtStart, state: "queued", created_at: at,
    }).returning(TASK_COLS));
    return taskOf(r as TaskDbRow);
  });
}

export async function loadTask(db: Db, id: number): Promise<Task | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("tasks").select(TASK_COLS).where("id", "=", id));
  return r ? taskOf(r as TaskDbRow) : null;
}

/** The item's live tasks (queued or running), oldest first. */
export async function liveTasks(db: Db, item: ItemKey): Promise<Task[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("tasks").select(TASK_COLS).where("repo", "=", item.repo).where("number", "=", item.number)
    .where("state", "in", ["queued", "running"]).orderBy("id"));
  return rows.map((r) => taskOf(r as TaskDbRow));
}

export async function liveTasksMany(db: Db, items: ItemKey[]): Promise<Map<string, Task[]>> {
  const out = new Map<string, Task[]>();
  if (!items.length) return out;
  const q = queryDb(db);
  for (const part of kx.chunks(items.map((i): [string, number] => [i.repo, i.number]))) {
    const rows = await q.all(q.k.selectFrom("tasks").select(TASK_COLS).where(kx.refIn(db, "tasks", part)).where("state", "in", ["queued", "running"]).orderBy("id"));
    for (const r of rows) {
      const t = taskOf(r as TaskDbRow);
      const list = out.get(keyOf(t.item));
      if (list) list.push(t);
      else out.set(keyOf(t.item), [t]);
    }
  }
  return out;
}

/** Queued tasks across items, for the task worker and the runners' pick, oldest first. `notBefore` is the caller's to check. */
export async function queuedTasks(db: Db, o?: { repo?: string; kinds?: TaskKind[]; limit?: number }): Promise<Task[]> {
  if (o?.kinds && !o.kinds.length) return [];
  const q = queryDb(db);
  let sel = q.k.selectFrom("tasks").select(TASK_COLS).where("state", "=", "queued");
  if (o?.repo !== undefined) sel = sel.where("repo", "=", o.repo);
  if (o?.kinds) sel = sel.where(kx.inList(db, "kind", o.kinds));
  sel = sel.orderBy("created_at").orderBy("id");
  if (o?.limit !== undefined) sel = sel.limit(o.limit);
  return (await q.all(sel)).map((r) => taskOf(r as TaskDbRow));
}

/**
 * The queued tasks with the part of their item's row the routing reads (RouteRow), oldest first, for a routing pass: the tasks carry
 * no instruction or result (both null), so a task is loaded whole (loadTask) before it runs. Tasks of an item with no row are left out.
 */
export async function queuedRouteCands(db: Db): Promise<{ task: Task; row: RouteRow }[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("tasks as t").innerJoin("item_state as s", (j) => j.onRef("s.repo", "=", "t.repo").onRef("s.number", "=", "t.number"))
    .select(["t.id", "t.repo", "t.number", "t.kind", "t.scope", "t.pushes", "t.trigger", "t.requested_by", "t.requested_via", "t.head_at_start", "t.state", "t.outcome",
      "t.pushed_head", "t.tries", "t.infra_failures", "t.not_before", "t.session_id", "t.created_at", "t.ended_at",
      "s.kind as item_kind", "s.state as item_state", "s.goal", "s.weight", "s.wait_kind", "s.red_main", "s.started_by", "s.started_at", "s.started_via", "s.approved_by", "s.approved_at", "s.approved_via"])
    .where("t.state", "=", "queued").orderBy("t.created_at").orderBy("t.id"));
  const by = (login: string | null, at: string | null, via: string | null): By | null => (login === null || at === null ? null : { login, at, via: (via ?? "github") as Via });
  return rows.map((r) => ({
    task: taskOf({ ...(r as unknown as TaskDbRow), instruction: null, result: null }),
    row: {
      item: { repo: r.repo as string, number: Number(r.number) }, kind: r.item_kind as RouteRow["kind"], state: r.item_state as RouteRow["state"], goal: (r.goal ?? null) as RouteRow["goal"], weight: Number(r.weight),
      started: by(r.started_by as string | null, r.started_at as string | null, r.started_via as string | null),
      approved: by(r.approved_by as string | null, r.approved_at as string | null, r.approved_via as string | null),
      redMain: parse<RouteRow["redMain"]>(r.red_main as string | null, null), wait: r.wait_kind === null ? null : { kind: r.wait_kind as NonNullable<RouteRow["wait"]>["kind"] },
    },
  }));
}

/** The item's tasks, oldest first. With `limit`, the latest that many (created at or before `atMost`, when given). */
export async function tasksOf(db: Db, item: ItemKey, o?: { limit?: number; atMost?: string }): Promise<Task[]> {
  const q = queryDb(db);
  let sel = q.k.selectFrom("tasks").select(TASK_COLS).where("repo", "=", item.repo).where("number", "=", item.number);
  if (o?.atMost !== undefined) sel = sel.where("created_at", "<=", o.atMost);
  const rows = await q.all(o?.limit === undefined ? sel.orderBy("id") : sel.orderBy("id", "desc").limit(o.limit));
  if (o?.limit !== undefined) rows.reverse();
  return rows.map((r) => taskOf(r as TaskDbRow));
}

/** The item's plan tasks and issue reviews that ended with a result, oldest first: what its plans and current plan read (src/task/plan.ts). */
export async function planTasksOf(db: Db, item: ItemKey): Promise<Task[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("tasks").select(TASK_COLS).where("repo", "=", item.repo).where("number", "=", item.number)
    .where("state", "=", "done").where("outcome", "=", "replied").where((eb) => eb.or([eb("kind", "=", "plan"), eb.and([eb("kind", "=", "review"), eb("scope", "=", "issue")])])).orderBy("id"));
  return rows.map((r) => taskOf(r as TaskDbRow));
}

/**
 * Moves a task's state; false when it was not in `from`. A move to done or cancelled sets `ended_at` to `at`; a field left out of
 * the patch is not changed.
 */
export async function moveTask(db: Db, id: number, from: TaskState[], patch: { state: TaskState; at: string; outcome?: Task["outcome"]; result?: TaskResult | null; pushedHead?: string | null; tries?: number; infraFailures?: number; notBefore?: string | null; sessionId?: number | null }): Promise<boolean> {
  if (!from.length) return false;
  const q = queryDb(db);
  const set: Record<string, unknown> = { state: patch.state, ended_at: patch.state === "done" || patch.state === "cancelled" ? patch.at : null };
  if (patch.outcome !== undefined) set.outcome = patch.outcome;
  if (patch.result !== undefined) set.result = patch.result === null ? null : json(patch.result);
  if (patch.pushedHead !== undefined) set.pushed_head = patch.pushedHead;
  if (patch.tries !== undefined) set.tries = patch.tries;
  if (patch.infraFailures !== undefined) set.infra_failures = patch.infraFailures;
  if (patch.notBefore !== undefined) set.not_before = patch.notBefore;
  if (patch.sessionId !== undefined) set.session_id = patch.sessionId;
  return db.write(async () => {
    if ((await q.run(q.k.updateTable("main.tasks").set(set as never).where("id", "=", id).where("state", "in", from))).changes !== 1) return false;
    // A task that stops running wakes the job parked on one of its waits (src/runner/park.ts), which then sees the stop.
    if (from.includes("running") && patch.state !== "running") await wakeJobs(db, [wakeKey.task(id)]);
    return true;
  });
}

/**
 * Of tasks `ids`, those still running; inside a write on Postgres their rows are locked for share, so a move out of running waits
 * for the caller's transaction (a park, src/data/jobs/park.ts).
 */
export async function runningTasksOf(db: Db, ids: number[]): Promise<number[]> {
  if (!ids.length) return [];
  const q = queryDb(db);
  const sel = q.k.selectFrom("main.tasks").select(["id", "state"]).where(kx.inList(db, "id", ids, "bigint")).orderBy("id");
  const rows = await q.all(db.dialect === "postgres" && db.inTransaction("write") ? sel.forShare() : sel);
  return rows.filter((r) => r.state === "running").map((r) => Number(r.id));
}

/**
 * Whether a task's end leaves what started it in place: a nothing-to-do, a pushing kind that only replied, or a delta review
 * with no accepted verdict. A nothing-to-do moved the item on when it marked parts fixed (a fix that found them made), found
 * that the branch cannot take the default branch's merge (`landing`: the PR goes to a merge batch), or kept the head as it is
 * for a batch (`resolution`).
 */
/** The landing an older release kept in a task's result (`forkWorkflows`, `pushDenied`), which its tries still read as progress. */
const legacyLanding = (result: TaskResult | null): boolean => {
  const old = result as { forkWorkflows?: string[]; pushDenied?: string } | null;
  return !!old?.forkWorkflows?.length || !!old?.pushDenied;
};

export function endsWithoutProgress(task: { kind: TaskKind; scope: Task["scope"]; pushes: boolean }, outcome: Task["outcome"], result: TaskResult | null): boolean {
  if (outcome === "nothing-to-do") return !result?.fixedParts?.length && !result?.landing && !result?.resolution && !legacyLanding(result);
  if (outcome !== "replied") return false;
  if (task.pushes) return true;
  return task.kind === "review" && task.scope === "delta" && result?.accepted === undefined;
}

/**
 * A CI fix that found nothing of the PR's to fix (a nothing-to-do with no progress): the failure is the default branch's, which
 * may have fixed it since, or a flake. It is no failed try (Tries.notOurs). A red-main PR's CI fix, whose failure is its task,
 * one for a merge car the PR failed alone in (its end sets the ejection aside), and a car's CI fix (the train goes on without
 * it) count as any task's.
 */
export function notOursEnd(task: { kind: TaskKind; scope: Task["scope"]; pushes: boolean; trigger: TaskTrigger }, outcome: Task["outcome"], result: TaskResult | null): boolean {
  return task.kind === "ci-fix" && !task.trigger.redMain && !task.trigger.failedBatch && !task.trigger.carFix && outcome === "nothing-to-do" && endsWithoutProgress(task, outcome, result);
}

/**
 * Retry counts at a head (design 3.5), keyed by `triesKey`: by kind, and each do task on its own. Work tries come from the
 * item's tasks at `head` that are in the window of `since` (`ItemRow.triesSince`; null counts every task at the head):
 * created at or after it, still live, or with a run that ended at or after it. A task queued before the reset keeps
 * counting, so its tries reach failed-twice, and so does the task a failed-twice question names after its last run. Infra
 * failures are the infra ends since `since` of those tasks and of every live task, whatever head it started at: a task
 * queued before an author's push keeps retrying, and its backoff series must still rise to the `infra` wait. Not counted:
 * AutoCraft's own faults (FaultEnd), progress stops, and the newest run of a running task, whose end the reducer is applying
 * now. A progress stop the retry rule did not let go on (its task had a stop that went on already) was a failed work try.
 * A failed work try that was AutoCraft's own fault (`FailedEnd.own`, kept as task_runs.fault `own`) counts under the code it
 * failed on: once new code released the own faults (`releasedAt`, src/runner/core-health.ts releaseFaults) after it
 * ended, it no longer counts, so the step is tried again under the new code, unless the newest counted try of its key was
 * the work's failure. A null head counts the tasks at every head:
 * an issue's tries are per issue, while its tasks start at the default branch's head of the time.
 */
export async function triesAt(db: Db, item: ItemKey, head: string | null, since: string | null, releasedAt: string | null = null): Promise<Partial<Record<TriesKey, Tries>>> {
  const q = queryDb(db);
  const scoped = <T extends { where: (...a: any[]) => T }>(sel: T): T => {
    if (head === null && since === null) return sel;
    const atHead = (eb: any) => (head === null ? [] : [eb("t.head_at_start", "=", head)]);
    const endedSince = (eb: any) => eb.exists(eb.selectFrom("task_runs as e").select(eb.lit(1).as("one")).whereRef("e.task_id", "=", "t.id").where("e.ended_at", ">=", since));
    return sel.where((eb: any) => eb.or([
      eb.and([...atHead(eb), ...(since === null ? [] : [eb.or([eb("t.created_at", ">=", since), endedSince(eb)])])]),
      eb("t.state", "in", ["queued", "running"]),
    ]));
  };
  const tasks = scoped(q.k.selectFrom("tasks as t")
    .select(["t.id", "t.kind", "t.scope", "t.pushes", "t.state", "t.outcome", "t.result", "t.trigger", "t.tries", "t.head_at_start", "t.created_at", "t.ended_at"])
    .where("t.repo", "=", item.repo).where("t.number", "=", item.number));
  const runs = scoped(q.k.selectFrom("task_runs as r").innerJoin("tasks as t", "t.id", "r.task_id").select(["r.id", "r.task_id", "r.end_kind", "r.outcome", "r.layer", "r.fault", "r.error", "r.ended_at"])
    .where("t.repo", "=", item.repo).where("t.number", "=", item.number));
  const [taskRows, runRows] = await Promise.all([q.all(tasks.orderBy("t.id")), q.all(runs.orderBy("r.id"))]);
  const endedSince = new Set(runRows.filter((r) => since !== null && r.ended_at !== null && (r.ended_at as string) >= since).map((r) => Number(r.task_id)));
  const counted = (t: { id: number | string; state: string; head_at_start: string | null; created_at: string }) => (head === null || t.head_at_start === head)
    && (since === null || t.created_at >= since || t.state === "queued" || t.state === "running" || endedSince.has(Number(t.id)));
  const out: Partial<Record<TriesKey, Tries>> = {};
  const keyOfTask = new Map<number, TriesKey>();
  const running = new Set<number>();
  // The `tries` of each counted task that runs may still take off `work`: a failed run whose end the reducer never applied raised none.
  const triesLeft = new Map<number, number>();
  const stalledTasks = new Set<number>();
  for (const t of taskRows) {
    const trigger = parse<TaskTrigger>(t.trigger as string | null, {});
    const key = triesKey({ kind: t.kind as TaskKind, id: Number(t.id), trigger }) as TriesKey;
    keyOfTask.set(Number(t.id), key);
    if (t.state === "running") running.add(Number(t.id));
    const e = (out[key] ??= { head, since, work: 0, infra: 0 });
    if (!counted(t as { id: number; state: string; head_at_start: string | null; created_at: string })) continue;
    triesLeft.set(Number(t.id), Number(t.tries));
    e.work += Number(t.tries);
    // An end that leaves the trigger in place counts as one failed work try (design 3.4); `tries` is raised only by failed runs.
    const result = parse<TaskResult | null>(t.result as string | null, null);
    const shape = { kind: t.kind as TaskKind, scope: t.scope as Task["scope"], pushes: Number(t.pushes) === 1, trigger };
    if (t.kind === "update" && trigger.notOurs) (e.updatedFor ??= []).push(trigger.notOurs.main);
    const notOurs = t.state === "done" && notOursEnd(shape, t.outcome as Task["outcome"], result);
    if (notOurs) (e.notOurs ??= []).push({ taskId: Number(t.id), tests: trigger.failingTests ?? [] });
    const stalled = t.state === "done" && !notOurs && endsWithoutProgress(shape, t.outcome as Task["outcome"], result);
    if (stalled) { e.work += 1; stalledTasks.add(Number(t.id)); }
    if (t.state === "done") e.nothingToDo = stalled && t.outcome === "nothing-to-do";
    if (Number(t.tries) > 0 || t.outcome === "nothing-to-do") e.lastTaskId = Number(t.id);
  }
  const newest = new Map<number, number>();
  for (const r of runRows) newest.set(Number(r.task_id), Number(r.id));
  // Per key: own faults from before the release, and whether the newest counted try was an own fault. Only then are they
  // released: a question whose last failure was the work's stays.
  const releasable = new Map<TriesKey, number>();
  const lastTry = new Map<TriesKey, { at: string; own: boolean }>();
  const tried = (key: TriesKey, at: string, own: boolean) => { if (at >= (lastTry.get(key)?.at ?? "")) lastTry.set(key, { at, own }); };
  // Per task: its stops that a later run went on from, before the run read now (stopsOfRuns).
  const wentOn = new Map<number, number>();
  for (const r of runRows) {
    if (r.ended_at === null) continue;
    const taskId = Number(r.task_id);
    const e = out[keyOfTask.get(taskId) as TriesKey];
    if (!e) continue;
    const ended = r.ended_at as string;
    const applying = running.has(taskId) && newest.get(taskId) === Number(r.id);
    const key = keyOfTask.get(taskId)!;
    // A progress stop is never an own fault.
    const stopped = r.end_kind === "infra" && isStopLayer(r.layer as string | null);
    const unread = r.end_kind === "infra" && r.layer === UNREAD_LAYER;
    const own = !stopped && !unread && ownFault(r);
    const before = wentOn.get(taskId) ?? 0;
    if (stopped && wentOnOfLayer(r.layer as string) === true) wentOn.set(taskId, before + 1);
    // A stop that could not go on ended the try as a failed one, which raised the task's `tries` as a failed end does.
    const countedStop = stopped && before >= STOPS_CONTINUED_MAX;
    // A call its bound Task Runner gave back says nothing about the task or a layer (retry.ts): it never counts, also for runs before this rule.
    const givenBack = r.end_kind === "infra" && r.layer === "runner" && String(r.error ?? "").startsWith(GIVEN_BACK);
    if (r.end_kind === "infra" && !stopped && !own && !givenBack && (since === null || ended >= since) && !applying) {
      if (unread) e.unread = (e.unread ?? 0) + 1;
      else e.infra += 1;
    }
    // Each failed run raised its task's `tries` by one, so a released own fault can come off `work` again.
    const left = triesLeft.get(taskId) ?? 0;
    if (countedStop && left > 0 && !applying) {
      triesLeft.set(taskId, left - 1);
      tried(key, ended, false);
    } else if (r.outcome === "failed" && left > 0 && !applying) {
      triesLeft.set(taskId, left - 1);
      tried(key, ended, own);
      if (own && releasedAt !== null && ended < releasedAt) releasable.set(key, (releasable.get(key) ?? 0) + 1);
      else if (own) e.own = (e.own ?? 0) + 1;
    } else if (r.end_kind === "outcome" && stalledTasks.has(taskId) && newest.get(taskId) === Number(r.id)) tried(key, ended, false);
    if (e.lastEndedAt === undefined || ended >= e.lastEndedAt) {
      e.lastEndedAt = ended;
      delete e.lastLayer;
      delete e.lastFault;
      delete e.lastUnread;
      if (r.end_kind === "infra" && own) e.lastFault = true;
      else if (unread) e.lastUnread = (r.error as string | null) ?? "";
      else if (r.end_kind === "infra" && !stopped) e.lastLayer = r.layer as InfraLayer;
    }
  }
  for (const [key, n] of releasable) if (lastTry.get(key)?.own) out[key]!.work -= n;
  return out;
}

// ---- task_runs

type RunDbRow = {
  id: number | string; task_id: number | string; try: number | string; runner_login: string | null; runner_helper: string | null; call_id: string | null;
  workspace_id: string | null; requested_workspace_id: string | null; claimed_at: string; ended_at: string | null; end_kind: string | null; outcome: string | null; layer: string | null;
  fault: string | null; error: string | null; end_data: string | null; gate: string | null; turns: number | string; cost: number | string; cost_unreported: number | string; transcript: string | null;
};
/** Every column but pass_record, which only a resumed try reads (loadPassRecord). */
const RUN_COLS = kx.cols("task_runs").filter((c) => c !== "pass_record");

/** What `end_data` holds for an outcome end: the parts of a RunEnd the table has no column for. `error` holds a failed end's `why`. */
type OutcomeData = { why?: string; result?: TaskResult; cannot?: CannotBlock; pushedHead?: string };

/**
 * A diff that could not be read (UnreadEnd) is stored as end_kind `infra` with this layer, which no InfraLayer takes, as a
 * progress stop is (STOP_LAYERS); its head is in `end_data`.
 */
export const UNREAD_LAYER = "diff-unread";
type UnreadData = { head: string };

/** What `end_data` holds for a progress stop (src/data/task/stops.ts STOP_LAYERS); readers go through `endOf`. */
type StoppedData = { limit: SessionLimit; note: string; fromStop?: true };

/**
 * Whether a run failed on AutoCraft's own fault: fault `own`, or layer `harness`, the only mark of a release before the fault
 * column. Drop the layer test with the layer write in endRun, after the next deploy after 2026-12-07.
 */
const ownFault = (r: { fault: string | null; layer: string | null }): boolean => r.fault === "own" || r.layer === "harness";

function endOf(r: RunDbRow): RunEnd | null {
  if (r.end_kind === null) return null;
  if (r.end_kind === "infra" && isStopLayer(r.layer)) {
    const d = parse<StoppedData>(r.end_data, { limit: "cap", note: "" });
    const wentOn = wentOnOfLayer(r.layer as string);
    return { end: "stopped", limit: d.limit, error: r.error ?? "", note: d.note, ...(wentOn !== undefined && { wentOn }), ...(d.fromStop && { fromStop: true as const }) };
  }
  if (r.end_kind === "infra" && r.layer === UNREAD_LAYER) return { end: "unread", head: parse<UnreadData>(r.end_data, { head: "" }).head, error: r.error ?? "" };
  const own = ownFault(r);
  if (r.end_kind === "infra") return own ? { end: "fault", error: r.error ?? "" } : { end: "infra", layer: r.layer as InfraLayer, error: r.error ?? "" };
  const d = parse<OutcomeData>(r.end_data, {});
  if (r.outcome === "failed") return { end: "outcome", outcome: "failed", why: d.why ?? r.error ?? "", ...(d.result ? { result: d.result } : {}), ...(d.cannot ? { cannot: d.cannot } : {}), ...(own ? { own: true as const } : {}) };
  return { end: "outcome", outcome: r.outcome as "pushed", result: d.result ?? { summary: "" }, ...(d.pushedHead ? { pushedHead: d.pushedHead } : {}) };
}

const runOf = (r: RunDbRow): TaskRun => ({
  id: Number(r.id), taskId: Number(r.task_id), try: Number(r.try),
  runner: r.runner_login === null ? null : { login: r.runner_login, helper: r.runner_helper }, callId: r.call_id, workspaceId: r.workspace_id,
  ...(r.requested_workspace_id !== null && { requestedWorkspaceId: r.requested_workspace_id }),
  claimedAt: r.claimed_at, endedAt: r.ended_at, end: endOf(r), gate: parse<GateRecord[]>(r.gate, []), turns: Number(r.turns), cost: Number(r.cost),
  ...(Number(r.cost_unreported) > 0 && { costUnreported: Number(r.cost_unreported) }), transcript: r.transcript,
});

export async function insertRun(db: Db, run: Omit<TaskRun, "id" | "endedAt" | "end" | "gate" | "turns" | "cost" | "transcript">): Promise<TaskRun> {
  const q = queryDb(db);
  return db.write(async () => {
    const r = await q.get(q.k.insertInto("task_runs").values({
      task_id: run.taskId, try: run.try, runner_login: run.runner?.login ?? null, runner_helper: run.runner?.helper ?? null, call_id: run.callId,
      workspace_id: run.workspaceId, claimed_at: run.claimedAt,
    }).returning(RUN_COLS));
    return runOf(r as RunDbRow);
  });
}

/** Ends a live run once; false when it had ended. */
/** Ends an open run; false when it had ended. `turns` and `cost` replace what the run's turns added (noteRun) only when given. */
export async function endRun(db: Db, id: number, end: RunEnd, o: { at: string; turns?: number; cost?: number; transcript?: string | null }): Promise<boolean> {
  const q = queryDb(db);
  let error: string | null = null, endData: string | null = null;
  // An own fault (and an own failed try, which triesAt releases under new code; a cannot end is never one) is fault `own`.
  // AutoCraft's own fault is stored as an end without an outcome, as an infra end is. Layer `harness` beside fault `own` keeps
  // a rollback to the release before the fault column reading both as AutoCraft's own; drop it after the next deploy after
  // 2026-12-07 (with ownFault's layer test).
  const own = end.end === "fault" || (end.end === "outcome" && end.outcome === "failed" && end.own === true && !end.cannot);
  if (end.end === "infra" || end.end === "fault") error = end.error;
  else if (end.end === "unread") {
    error = end.error;
    endData = json({ head: end.head } satisfies UnreadData);
  } else if (end.end === "stopped") {
    error = end.error;
    endData = json({ limit: end.limit, note: end.note, ...(end.fromStop && { fromStop: true as const }) } satisfies StoppedData);
  } else if (end.outcome === "failed") {
    error = end.why;
    endData = json({ why: end.why, ...(end.result ? { result: end.result } : {}), ...(end.cannot ? { cannot: end.cannot } : {}) } satisfies OutcomeData);
  }
  else endData = json({ result: end.result, ...(end.pushedHead ? { pushedHead: end.pushedHead } : {}) } satisfies OutcomeData);
  return db.write(async () => {
    const ended = (await q.run(q.k.updateTable("task_runs").set({
    ended_at: o.at, end_kind: end.end === "fault" || end.end === "stopped" || end.end === "unread" ? "infra" : end.end, outcome: end.end === "outcome" ? end.outcome : null,
    layer: end.end === "infra" ? end.layer : end.end === "stopped" ? STOP_LAYERS.stopped : end.end === "unread" ? UNREAD_LAYER : own ? "harness" : null, fault: own ? "own" : null, error, end_data: endData,
    ...(o.turns !== undefined && { turns: o.turns }), ...(o.cost !== undefined && { cost: o.cost }), transcript: o.transcript ?? null,
    // A run the task goes on from (a stop, an infra end) keeps its passes record for the next try; any other end drops it.
    ...(end.end !== "stopped" && end.end !== "infra" && { pass_record: null }),
    }).where("id", "=", id).where("ended_at", "is", null))).changes === 1;
    // The run's journal serves only its own next job; a later try starts its stages afresh.
    if (ended) await q.run(q.k.deleteFrom("main.task_run_stages").where("run_id", "=", id));
    return ended;
  });
}

/** Whether a run ended on AutoCraft's own fault (FaultEnd) after `after`, or ever when `after` is null. */
export async function ownFaultAfter(db: Db, after: string | null): Promise<boolean> {
  const q = queryDb(db);
  let sel = q.k.selectFrom("task_runs").select("id").where((eb) => eb.or([eb("fault", "=", "own"), eb("layer", "=", "harness")])).where("end_kind", "=", "infra");
  if (after !== null) sel = sel.where("ended_at", ">", after);
  return (await q.get(sel.limit(1))) !== undefined;
}

/** The runs that ended on AutoCraft's own fault (FaultEnd) at or after `since`, newest task first, one per task. */
export async function ownFaultsSince(db: Db, since: string): Promise<{ taskId: number; kind: string; item: ItemKey; at: string; error: string }[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("task_runs as r").innerJoin("tasks as t", "t.id", "r.task_id")
    .select(["r.task_id", "t.kind", "t.repo", "t.number", "r.ended_at", "r.error"])
    .where((eb) => eb.or([eb("r.fault", "=", "own"), eb("r.layer", "=", "harness")])).where("r.end_kind", "=", "infra").where("r.ended_at", ">=", since).orderBy("r.id", "desc").limit(50));
  const seen = new Set<number>();
  return rows.flatMap((r) => {
    const taskId = Number(r.task_id);
    if (seen.has(taskId)) return [];
    seen.add(taskId);
    return [{ taskId, kind: r.kind as string, item: { repo: r.repo as string, number: Number(r.number) }, at: r.ended_at as string, error: (r.error as string | null) ?? "" }];
  }).slice(0, 20);
}

export async function addGateRecord(db: Db, runId: number, record: GateRecord): Promise<void> {
  const q = queryDb(db);
  await db.write(async () => {
    const r = await q.get(q.k.selectFrom("task_runs").select("gate").where("id", "=", runId));
    if (!r) return;
    const gate = parse<GateRecord[]>(r.gate, []);
    // One record per gate pass: a journaled stage's replay writes its record again when a stop came before it.
    if (record.commit !== undefined && gate.some((g) => g.turn === record.turn && g.commit === record.commit)) return;
    gate.push(record);
    await q.run(q.k.updateTable("task_runs").set({ gate: json(gate) }).where("id", "=", runId));
  });
}

export async function loadRun(db: Db, id: number): Promise<TaskRun | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("task_runs").select(RUN_COLS).where("id", "=", id));
  return r ? runOf(r as RunDbRow) : null;
}

/** The runs of each task, oldest first; one statement. */
export async function runsOfTasks(db: Db, taskIds: readonly number[]): Promise<Map<number, TaskRun[]>> {
  const out = new Map<number, TaskRun[]>();
  if (!taskIds.length) return out;
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("task_runs").select(RUN_COLS).where(kx.inList(db, "task_id", taskIds, "bigint")).orderBy("id"));
  for (const r of rows.map((x) => runOf(x as RunDbRow))) (out.get(r.taskId) ?? out.set(r.taskId, []).get(r.taskId)!).push(r);
  return out;
}

/** What the runs of all of an item's tasks cost together: the reported costs, and the turns that reported none. */
export async function itemRunCost(db: Db, item: ItemKey): Promise<{ cost: number; costUnreported: number }> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("task_runs as r").innerJoin("tasks as t", "t.id", "r.task_id")
    .select((eb) => [eb.fn.sum<number | string | null>("r.cost").as("cost"), eb.fn.sum<number | string | null>("r.cost_unreported").as("unreported")])
    .where("t.repo", "=", item.repo).where("t.number", "=", item.number));
  return { cost: Number(r?.cost ?? 0), costUnreported: Number(r?.unreported ?? 0) };
}

export async function runsOf(db: Db, taskId: number): Promise<TaskRun[]> {
  const q = queryDb(db);
  return (await q.all(q.k.selectFrom("task_runs").select(RUN_COLS).where("task_id", "=", taskId).orderBy("id"))).map((r) => runOf(r as RunDbRow));
}

/** A task's progress stops as its runs show them (stopsOfRuns); `exclude`: the run whose end is being applied. 1 statement. */
export async function taskStops(db: Db, taskId: number, exclude: number | null = null): Promise<TaskStops> {
  return stopsOfRuns(await runsOf(db, taskId), exclude);
}

/** Marks whether the task's next run went on from a stop's workspace (StoppedEnd.wentOn). 1 statement. */
export async function markStop(db: Db, runId: number, wentOn: boolean): Promise<void> {
  const q = queryDb(db);
  await db.write(async () => await q.run(q.k.updateTable("task_runs").set({ layer: wentOn ? STOP_LAYERS.wentOn : STOP_LAYERS.dropped })
    .where("id", "=", runId).where("end_kind", "=", "infra").where(kx.inList(db, "layer", STOPPED_LAYERS))));
}

/** The tasks of the runs claimed by a Task Runner, not ended and with no workspace recorded yet, by id. 1 statement; joins a wave. */
export async function unplacedRunTasks(db: Db): Promise<Map<number, Task>> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("tasks").select(TASK_COLS).where("id", "in", q.k.selectFrom("task_runs").select("task_id")
    .where("ended_at", "is", null).where("runner_login", "is not", null).where("workspace_id", "is", null)));
  return new Map(rows.map((r) => { const t = taskOf(r as TaskDbRow); return [t.id, t] as const; }));
}

/** Runs claimed and not ended, for the sweep and the runner lease checks. */
export async function liveRuns(db: Db, o?: { runner?: string }): Promise<TaskRun[]> {
  const q = queryDb(db);
  let sel = q.k.selectFrom("task_runs").select(RUN_COLS).where("ended_at", "is", null);
  if (o?.runner !== undefined) sel = sel.where("runner_login", "=", o.runner);
  return (await q.all(sel.orderBy("id"))).map((r) => runOf(r as RunDbRow));
}

/** How long a claimed run with no workspace and no call yet counts as about to call (liveRunLanes): its pod normally starts within it. */
export const FIRST_CALL_WAIT_MS = 3 * 60_000;

/**
 * The runs claimed and not ended: their login, what decides where they run (src/runner/core-route.ts runLane), and `calling`: the
 * run is about to take one of its runner's call slots, as its current call is queued and not yet leased, its workspace is ready
 * and it has made no call yet, or it was claimed within FIRST_CALL_WAIT_MS and has neither (so one routing pass after another does
 * not bind the same room again while its pod starts). A run whose call is leased (counted among the leases), whose pod is slow to
 * start, or that works between calls (a build, a check, a push) is not calling.
 */
export async function liveRunLanes(db: Db, nowMs: number): Promise<{ login: string; kind: TaskKind; pushes: boolean; requestedBy: { login: string } | null; calling: boolean }[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("task_runs as r").innerJoin("tasks as t", "t.id", "r.task_id")
    .select(["r.runner_login as login", "t.kind as kind", "t.pushes as pushes", "t.requested_by as requested_by", "r.call_id as call_id", "r.workspace_id as workspace_id", "r.claimed_at as claimed_at"])
    .where("r.ended_at", "is", null).where("r.runner_login", "is not", null));
  const callIds = [...new Set(rows.flatMap((r) => (r.call_id ? [Number(r.call_id)] : [])))];
  const queued = new Set(callIds.length
    ? (await q.all(q.k.selectFrom("main.remote_calls").select("id").where(kx.inList(db, "id", callIds, "bigint")).where("state", "=", "queued"))).map((c) => Number(c.id))
    : []);
  return rows.map((r) => ({
    login: r.login as string, kind: r.kind as TaskKind, pushes: Number(r.pushes) === 1, requestedBy: r.requested_by ? { login: r.requested_by as string } : null,
    calling: r.call_id ? queued.has(Number(r.call_id)) : r.workspace_id !== null || nowMs - Date.parse(r.claimed_at as string) < FIRST_CALL_WAIT_MS,
  }));
}
/**
 * The newest run of each running task when that run has ended: its end was written but the reducer has not applied it (a
 * lost `run-ended` or `run-lost`). The task step hands each end to the reducer again; the event keys make that idempotent.
 */
export async function endedRunsOfRunningTasks(db: Db, o?: { taskId?: number }): Promise<TaskRun[]> {
  const q = queryDb(db);
  let sel = q.k.selectFrom("task_runs as r").innerJoin("tasks as t", "t.id", "r.task_id").select(RUN_COLS.map((c) => `r.${c}` as const) as any)
    .where("t.state", "=", "running").where("r.ended_at", "is not", null)
    .where((eb: any) => eb.not(eb.exists(eb.selectFrom("task_runs as n").select(eb.lit(1).as("one")).whereRef("n.task_id", "=", "r.task_id").whereRef("n.id", ">", "r.id"))));
  if (o?.taskId !== undefined) sel = sel.where("r.task_id", "=", o.taskId);
  return (await q.all(sel.orderBy("r.id"))).map((r: unknown) => runOf(r as RunDbRow));
}
export * from "./sessions.ts";
export * from "./stops.ts";
export * from "./stages.ts";
