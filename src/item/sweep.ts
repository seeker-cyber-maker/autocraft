// The sweep (design 2.6): every 10 minutes re-run the reducer for every item that is not idle, parked or terminal, apply the
// end or reopening the mirror shows for a row in any state, and check invariants I1–I5. A sweep that changes an item's state
// counts in health as a missed event. T1.3.
import type { Db } from "../db/index.ts";
import { STATES, SWEPT_STATES, TERMINAL_STATES, WAIT_KINDS, itemId, proposalOf } from "./contract.ts";
import type { ItemEvent, ItemKey, ItemRow, State, Wait, WaitKind } from "./contract.ts";
import type { Task } from "../task/contract.ts";
import type { Question } from "./contract.ts";
import * as itemData from "../data/item/index.ts";
import * as taskData from "../data/task/index.ts";
import { mergeCallLive } from "../merge/adapter.ts";
import { recheckItem, reduceItem, stateOf } from "./reduce.ts";
import { liftMergeBreakers } from "./merge-breaker.ts";

export const SWEEP_EVERY_MS = 10 * 60_000;

export type Violation = { item: ItemKey; invariant: "I1" | "I2" | "I3" | "I4" | "I5" | "I8" | "I10"; detail: string };
export type SweepReport = { checked: number; corrected: { item: ItemKey; waitKind: WaitKind | null }[]; violations: Violation[] };
/** How far a sweep's re-runs got: the last item re-run (in repo, number order) and the report until then. */
export type SweepCursor = { after: ItemKey; checked: number; corrected: SweepReport["corrected"] };
/**
 * `from`: the cursor an interrupted run of the same sweep saved; its re-runs go on after it. `save` is called with the cursor every
 * CURSOR_EVERY re-runs, so a runner restart costs at most that many again.
 */
export type SweepOptions = { from?: SweepCursor | null; save?: (c: SweepCursor) => Promise<void> };

/** Re-runs between two saves of the cursor: about half a minute of a sweep on a large instance. */
export const CURSOR_EVERY = 25;

const PAGE = 200;

/** What the sweep reads and runs; each absent entry is the real one. */
export type SweepDeps = {
  itemsInStates: typeof itemData.itemsInStates;
  loadItemRow: typeof itemData.loadItemRow;
  loadItemRows: typeof itemData.loadItemRows;
  ensureItemRows: typeof itemData.ensureItemRows;
  openQuestionsOf: typeof itemData.openQuestionsOf;
  liveTasksMany: typeof taskData.liveTasksMany;
  liveRuns: typeof taskData.liveRuns;
  recheckItem: (db: Db, item: ItemKey, at: string) => ReturnType<typeof recheckItem>;
  mergeCallLive: typeof mergeCallLive;
  /** Lifts the merge breakers whose causes ended (src/item/merge-breaker.ts): a fix or revert the reducer did not see. */
  liftMergeBreakers: (db: Db) => Promise<string[]>;
  /** Open mirror items of tracked repos with no row (I1), at most `limit`. */
  openItemsWithoutRow: typeof itemData.openItemsWithoutRow;
  /** Idle and parked rows with a live task or an open question: the only ones of them whose invariants the schema does not hold. */
  restingRowsWithWork: typeof itemData.restingRowsWithWork;
  rowsOffMirror: typeof itemData.rowsOffMirror;
  reduceItem: (db: Db, event: ItemEvent) => ReturnType<typeof reduceItem>;
};

export const SWEEP_DEPS: SweepDeps = {
  itemsInStates: itemData.itemsInStates, loadItemRow: itemData.loadItemRow, loadItemRows: itemData.loadItemRows,
  ensureItemRows: itemData.ensureItemRows, openQuestionsOf: itemData.openQuestionsOf,
  liveTasksMany: taskData.liveTasksMany, liveRuns: taskData.liveRuns,
  recheckItem: (db, item, at) => recheckItem(db, item, at, "sweep"),
  mergeCallLive, openItemsWithoutRow: itemData.openItemsWithoutRow, restingRowsWithWork: itemData.restingRowsWithWork, liftMergeBreakers: (db) => liftMergeBreakers(db), rowsOffMirror: itemData.rowsOffMirror,
  reduceItem: (db, event) => reduceItem(db, event),
};

/**
 * Applies the end or reopening the mirror shows for a row it contradicts, in any state, then re-runs every working, waiting
 * and asking item (a state or wait either changes is a missed event, `corrected`), then checks
 * I1–I5 and I10 on every open row that can break one (every working, waiting and asking row; an idle or parked one with a live
 * task or an open question). An open mirror item with no row gets one (state idle) and is reported under I1.
 */
export async function sweep(db: Db, now: string, deps?: Partial<SweepDeps>, o: SweepOptions = {}): Promise<SweepReport> {
  const d = deps ? { ...SWEEP_DEPS, ...deps } : SWEEP_DEPS;
  const report: SweepReport = { checked: o.from?.checked ?? 0, corrected: [...o.from?.corrected ?? []], violations: [] };
  // First, so the items a lift resumes are re-run in this pass.
  await d.liftMergeBreakers(db);

  // Rows in any state whose end or reopening on GitHub never reached the core (a lost event, a write that sent none): the
  // event the mirror shows, applied first so the re-runs below see the result.
  for (const r of await d.rowsOffMirror(db)) {
    const event: ItemEvent = r.github === "OPEN" ? { item: r.item, at: now, key: `reopened:${r.updatedAt ?? now}`, kind: "reopened" }
      : r.github === "MERGED" ? { item: r.item, at: now, kind: "merged", by: r.mergedBy, sha: null } : { item: r.item, at: now, kind: "closed", by: null };
    const done = await d.reduceItem(db, event);
    if (done.after !== r.state) report.corrected.push({ item: r.item, waitKind: null });
  }

  // The re-runs take most of a sweep's time: a runner restart (a deploy) between two saves repeats only the re-runs since the last.
  let unsaved = 0;
  for await (const page of pages(db, d, SWEPT_STATES, o.from?.after)) {
    for (const item of page) {
      const before = await d.loadItemRow(db, item);
      if (before) {
        const r = await d.recheckItem(db, item, now);
        report.checked++;
        const wait = stateOf(r.next, before).wait;
        if (r.after !== before.state || (before.state === "waiting" && (wait?.kind !== before.wait?.kind || wait?.ref !== before.wait?.ref))) {
          report.corrected.push({ item, waitKind: before.wait?.kind ?? null });
        }
      }
      if (o.save && ++unsaved >= CURSOR_EVERY) {
        unsaved = 0;
        await o.save({ after: item, checked: report.checked, corrected: report.corrected });
      }
    }
  }

  const runsByTask = new Map<number, number>();
  for (const run of await d.liveRuns(db)) runsByTask.set(run.taskId, (runsByTask.get(run.taskId) ?? 0) + 1);
  // Working, waiting and asking rows in pages; of the idle and parked rows only those with a live task or an open question: the
  // schema's checks hold every other invariant of a resting row (no wait, no goal when idle, its parked fields), so the
  // others cannot break one.
  const checks = async function* (): AsyncGenerator<ItemKey[]> {
    yield* pages(db, d, SWEPT_STATES);
    const resting = await d.restingRowsWithWork(db);
    for (let i = 0; i < resting.length; i += PAGE) yield resting.slice(i, i + PAGE);
  };
  for await (const page of checks()) {
    const [rows, tasks, questions] = await db.together(() => Promise.all([
      d.loadItemRows(db, page),
      d.liveTasksMany(db, page),
      d.openQuestionsOf(db, page),
    ]));
    for (const item of page) {
      const row = rows.get(itemId(item));
      if (!row) continue;
      const live = tasks.get(itemId(item)) ?? [];
      const q = questions.get(itemId(item));
      const mergeInFlight = row.mergeStarted ? await d.mergeCallLive(db, row.mergeStarted) : false;
      const claimedRuns = live.reduce((n, t) => n + (runsByTask.get(t.id) ?? 0), 0);
      report.violations.push(...invariants(row, { tasks: live, claimedRuns, mergeInFlight, questions: q ? [q] : [] }));
    }
  }

  // I1: open items of tracked repos with no row, by one anti-join per chunk; each chunk's rows are created before the next read.
  for (let round = 0; round < I1_ROUNDS; round++) {
    const missing = await d.openItemsWithoutRow(db, I1_CHUNK);
    if (!missing.length) break;
    await d.ensureItemRows(db, missing, now);
    for (const m of missing) report.violations.push({ item: m.item, invariant: "I1", detail: "an open item of a tracked repo had no row; created idle" });
    if (missing.length < I1_CHUNK) break;
  }
  return report;
}

/** Rows the I1 check creates per read, and reads per sweep: the rest are created by the next sweep. */
const I1_CHUNK = 500;
const I1_ROUNDS = 20;

async function* pages(db: Db, d: SweepDeps, states: readonly State[], from?: ItemKey): AsyncGenerator<ItemKey[]> {
  let after: ItemKey | undefined = from;
  for (;;) {
    const page = await d.itemsInStates(db, states, { after, limit: PAGE });
    if (!page.length) return;
    yield page;
    if (page.length < PAGE) return;
    after = page[page.length - 1];
  }
}

const isLive = (t: Task) => t.state === "queued" || t.state === "running";

/**
 * I3 for a wait on the default branch's failures (ci `main:<repo>` with `main`): it names the failing checks it waits on, and
 * the red-main PR never waits on them, since its CI fix is what ends them. Null when the wait is none of these.
 */
export function mainWaitViolation(wait: Wait | null, redMainPr: boolean): string | null {
  if (wait?.kind !== "ci" || !wait.detail.main) return null;
  if (redMainPr) return `the red-main PR waits for the default branch's failures (${wait.ref}) instead of fixing them`;
  if (!wait.detail.main.checks.length) return `wait ${wait.ref} names no failing check of the default branch`;
  return null;
}

/**
 * I1–I5 and I10 for one row and what is live on it. Pure. I2–I5 are checked on open rows only: a post-merge review's claimed
 * run on a `merged` row is no violation (SWEPT_STATES). `mergeInFlight` is `mergeCallLive` (src/merge/adapter.ts) of the
 * row's `mergeStarted`, never the column alone: a row left working by a lost merge call is an I2 violation.
 */
export function invariants(row: ItemRow, live: { tasks: Task[]; claimedRuns: number; mergeInFlight: boolean; questions: Question[] }): Violation[] {
  const out: Violation[] = [];
  const add = (invariant: Violation["invariant"], detail: string) => out.push({ item: row.item, invariant, detail });
  const tasks = live.tasks.filter(isLive);
  const pushing = tasks.filter((t) => t.pushes);
  if (!STATES.includes(row.state)) add("I1", `unknown state ${String(row.state)}`);
  if (pushing.length > 1) add("I10", `${pushing.length} live pushing tasks (${pushing.map((t) => t.id).join(", ")})`);
  if (TERMINAL_STATES.includes(row.state)) return out;

  // I2: working exactly while a claimed run or a merge call in flight decides it (next() check 4).
  const p = pushing[0];
  const runningReadOnly = tasks.some((t) => !t.pushes && t.state === "running");
  const runs = p ? p.state === "running" : runningReadOnly;
  if (row.state === "working" && !(live.claimedRuns > 0 || live.mergeInFlight)) add("I2", "working with no claimed run and no merge call in flight");
  if (row.state === "waiting" && live.mergeInFlight) add("I2", "waiting while a merge call is in flight");
  if (row.state === "waiting" && runs && live.claimedRuns > 0) add("I2", `waiting while task ${p?.id ?? tasks.find((t) => t.state === "running")?.id} runs`);

  // I3: waiting exactly with one wait of the 10 kinds, with its ref and since; a time only on a backoff or a limit (I7).
  const w = row.wait;
  if ((row.state === "waiting") !== (w !== null)) add("I3", row.state === "waiting" ? "waiting with no wait" : `a wait (${w?.kind}) in state ${row.state}`);
  if (w) {
    if (!WAIT_KINDS.includes(w.kind)) add("I3", `unknown wait kind ${String(w.kind)}`);
    if (!w.ref || !w.since) add("I3", `wait ${w.kind} without its ref or since`);
    const until = (w as { until?: string }).until;
    const timed = w.kind === "backoff" || (w.kind === "paused" && w.detail.by === "limit");
    if (timed && !until) add("I3", `wait ${w.kind} without its time`);
    if (!timed && until) add("I3", `wait ${w.kind} carries a time`);
    const main = mainWaitViolation(w, row.redMain !== null);
    if (main) add("I3", main);
  }

  // I4: asking exactly with one open question. A proposal (the router's reading of an unclear message) is an offer beside the
  // workflow, open in any state but parked, merged or closed, so it counts for neither.
  const open = live.questions.filter((q) => q.state === "open" && !proposalOf(q));
  if (row.state === "asking" && open.length !== 1) add("I4", `asking with ${open.length} open questions`);
  if (row.state !== "asking" && open.length) add("I4", `question ${open.map((q) => q.id).join(", ")} open in state ${row.state}`);

  // I5: parked exactly with its kind, by whom and when; idle with no goal, no task and no question.
  if ((row.state === "parked") !== (row.parked !== null)) add("I5", row.state === "parked" ? "parked with no kind" : `parked data in state ${row.state}`);
  if (row.parked && (!row.parked.by || !row.parked.at)) add("I5", "parked without by whom or when");
  if (row.state === "idle") {
    if (row.goal !== null) add("I5", `idle with goal ${row.goal}`);
    if (tasks.length) add("I5", `idle with live task ${tasks.map((t) => t.id).join(", ")}`);
  }
  return out;
}
