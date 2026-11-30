// The reducer (design 2.6): for one item, in one transaction, lock the row, load its facts, apply the event, call next(),
// write the state, the event line and the effects. Idempotent. T1.3.
import type { Db } from "../db/index.ts";
import { AUTO_RULE, itemId, triesKey } from "./contract.ts";
import { t } from "../i18n/index.ts";
import type { Ask, Event, EventKind, Facts, ItemEvent, ItemKey, ItemKind, ItemRow, Next, Part, Question, RecheckEvent, Reduced, State, Tries, Via, Wait } from "./contract.ts";
import { HARNESS_KINDS, INFRA_LAYERS, WORK_TRIES_MAX, type CannotBlock, type FailedEnd, type FaultEnd, type InfraEnd, type RetryDecision, type RunEnd, type StoppedEnd, type Task, type TaskResult, type TaskSpec, type TaskState } from "../task/contract.ts";
import type { Effect } from "../effects/contract.ts";
import * as itemData from "../data/item/index.ts";
import * as taskData from "../data/task/index.ts";
import { loadItems } from "../data/mirror/index.ts";
import { loadTrackedRepos } from "../data/control/index.ts";
import { releaseFailedBatch } from "../data/merge/index.ts";
import { resolutionBranches } from "../data/landing/index.ts";
import { droppedPushes, fetchFreshness, headAccepted, loadFacts, prefetchFreshness, prefetchReads, prefetchSensitive, readPins, type FreshWant } from "./facts.ts";
import { failedTwiceAsk, next } from "./next.ts";
import { answersQuestion, applyCommands } from "../commands/apply.ts";
import { answer, ask, withdraw } from "./questions.ts";
import { resetTries, retryRule } from "../task/retry.ts";
import { enqueue } from "../effects/outbox.ts";
import { assignmentEffect } from "../effects/assignment.ts";
import { onMainCi } from "./red-main.ts";
import { ruleTakesUp } from "../runner/core-route.ts";
import { followUpEffects, postMergeEffects, postMergeReviewDue } from "../effects/followups.ts";
import { endItemSessions, stopTasks } from "../task/stop.ts";
import { liftMergeBreakers, tripForPostMerge } from "./merge-breaker.ts";
import { noteStep } from "./step-stats.ts";
import { actorOf, emit, eventKeyOf, eventLine, isItemEvent, LINE_KINDS, recheckLine } from "./events.ts";

// ---- seams ----------------------------------------------------------------------------------------------------------------

/**
 * Everything the reducer reads and writes, so a test or the simulator can run it over fakes. Each absent entry is the real
 * one; every call runs inside the reducer's write transaction.
 */
export type ReduceDeps = {
  lockItemRow: typeof itemData.lockItemRow;
  ensureItemRow: typeof itemData.ensureItemRow;
  writeItemRow: typeof itemData.writeItemRow;
  itemsWaitingOn: typeof itemData.itemsWaitingOn;
  /** Items in the given states, of one repo: a default-branch move re-checks the repo's open questions. */
  itemsInStates: typeof itemData.itemsInStates;
  /** Items with an open question of one kind: new code re-checks failed-twice questions, whose own-fault tries it releases. */
  itemsWithOpenQuestion: typeof itemData.itemsWithOpenQuestion;
  waitsDue: typeof itemData.waitsDue;
  eventApplied: typeof itemData.eventApplied;
  insertEventLine: typeof itemData.insertEventLine;
  insertTask: typeof taskData.insertTask;
  loadTask: typeof taskData.loadTask;
  loadRun: typeof taskData.loadRun;
  /** For a run's end: the task's progress stops before it (whether one went on, and one its next run goes on from). */
  taskStops: typeof taskData.taskStops;
  moveTask: typeof taskData.moveTask;
  insertRun: typeof taskData.insertRun;
  /** The mirror's kind of an item the core has no row for yet; null when the mirror does not have it. */
  itemKindOf: (db: Db, item: ItemKey) => Promise<ItemKind | null>;
  loadFacts: typeof loadFacts;
  /** Whether a head is the row's accepted head or reached from it by AutoCraft's own pushes (I8). */
  headAccepted: typeof headAccepted;
  /** For someone else's push: the heads of our own pushes it dropped, when the branch went back under the accepted head. */
  droppedPushes: typeof droppedPushes;
  /** The branches that hold the PR's conflict resolutions for a batch (src/data/landing). */
  resolutionBranches: typeof resolutionBranches;
  next: typeof next;
  applyCommands: typeof applyCommands;
  answer: typeof answer;
  ask: typeof ask;
  withdraw: typeof withdraw;
  retryRule: typeof retryRule;
  enqueue: typeof enqueue;
  onMainCi: typeof onMainCi;
  followUpEffects: typeof followUpEffects;
  postMergeReviewDue: typeof postMergeReviewDue;
  /** Trips the repo's merge breaker for a post-merge review's pausing findings (src/item/merge-breaker.ts). */
  tripForPostMerge: typeof tripForPostMerge;
  /** Lifts the repo's merge breaker once its causes ended; re-checked when an item of the repo merges or closes. */
  liftMergeBreakers: typeof liftMergeBreakers;
  emit: typeof emit;
  /** Sets aside the failed batch a PR failed alone in, when it still holds the head (Intent.release). */
  releaseFailedBatch: typeof releaseFailedBatch;
  /** Ends what the tasks this step cancelled hold outside their rows: calls, a read-only session, gate build tasks (src/task/stop.ts). */
  stopTasks: typeof stopTasks;
  /** Ends the sessions and workspaces of an item that stopped (parked, merged, closed). */
  endItemSessions: typeof endItemSessions;
  /** An item's autorepin pins from GitHub, for the registered poll; called outside the transaction. */
  readPins: typeof readPins;
  /** Freshness read from git into the loader's cache, before the transaction; called outside it. */
  prefetchFreshness: typeof prefetchFreshness;
  /** Freshness answers the transaction missed, read after its commit; called outside it. */
  fetchFreshness: typeof fetchFreshness;
  /** A rule-approved PR head's sensitive-content reasons from GitHub into the loader's cache, before the transaction. */
  prefetchSensitive: typeof prefetchSensitive;
  /** An open PR's failed head logs and unseen workflow diffs from GitHub and git into the loader's caches, before the transaction. */
  prefetchReads: typeof prefetchReads;
  /** The tracked repos' names, which a command's autorepin target is read against. */
  trackedRepos: (db: Db) => Promise<string[]>;
};

async function mirrorKind(db: Db, item: ItemKey): Promise<ItemKind | null> {
  const row = (await loadItems(db, [item], "ref")).get(itemId(item));
  return row?.kind === "pr" || row?.kind === "issue" ? row.kind : null;
}

export const REDUCE_DEPS: ReduceDeps = {
  lockItemRow: itemData.lockItemRow, ensureItemRow: itemData.ensureItemRow, writeItemRow: itemData.writeItemRow,
  itemsWaitingOn: itemData.itemsWaitingOn, itemsInStates: itemData.itemsInStates, itemsWithOpenQuestion: itemData.itemsWithOpenQuestion, waitsDue: itemData.waitsDue, eventApplied: itemData.eventApplied,
  insertEventLine: itemData.insertEventLine, insertTask: taskData.insertTask,
  loadTask: taskData.loadTask, loadRun: taskData.loadRun, taskStops: taskData.taskStops, moveTask: taskData.moveTask, insertRun: taskData.insertRun,
  itemKindOf: mirrorKind,
  loadFacts, headAccepted, droppedPushes, resolutionBranches, next, applyCommands, answer, ask, withdraw, retryRule, enqueue, onMainCi, followUpEffects, postMergeReviewDue,
  tripForPostMerge, liftMergeBreakers,
  // Through a wrapper: events.ts imports this module, so its binding is read at call time.
  emit: (db, ...events) => emit(db, ...events),
  releaseFailedBatch, readPins, prefetchFreshness, fetchFreshness, prefetchSensitive, prefetchReads,
  trackedRepos: async (db) => [...(await loadTrackedRepos(db)).keys()],
  // Through wrappers: src/task/stop.ts sits in an import cycle with this module's importers.
  stopTasks: (db, ids, at) => stopTasks(db, ids, at),
  endItemSessions: (db, item, at, why) => endItemSessions(db, item, at, why),
};

const depsOf = (d?: Partial<ReduceDeps>): ReduceDeps => (d ? { ...REDUCE_DEPS, ...d } : REDUCE_DEPS);

// ---- entry points ---------------------------------------------------------------------------------------------------------

/**
 * Applies one event: an item event to its item, a re-check event to every item waiting on one of its keys. `after` is the
 * previous time-due call's time, so infra waits come due at each hourly mark (`waitsDue`).
 */
export async function reduce(db: Db, event: Event, o?: { after?: string; deps?: Partial<ReduceDeps> }): Promise<Reduced[]> {
  const d = depsOf(o?.deps);
  if (isItemEvent(event)) return [await reduceItem(db, event, d)];
  return await recheck(db, event, d, o?.after);
}

async function recheck(db: Db, event: RecheckEvent, d: ReduceDeps, after?: string): Promise<Reduced[]> {
  if (event.kind === "main-ci") await db.write(() => d.onMainCi(db, event.repo, event.head, event.red, event.failing, event.at));
  const items = event.kind === "time-due" ? await d.waitsDue(db, event.at, { after }) : event.keys.length ? await d.itemsWaitingOn(db, event.keys) : [];
  // A question's cause can read the default branch: a failed-alone batch is set aside once the branch moves past its base, and
  // failures can be the default branch's. Questions carry no re-check key, so each default-branch head re-runs the repo's.
  if (event.kind === "main-ci") items.push(...(await d.itemsInStates(db, ["asking"], { repo: event.repo })));
  // New code released AutoCraft's own faults (src/runner/core-health.ts releaseFaults): it may have fixed what failed on any
  // layer, so every infra wait is re-checked (queuedHold tries again at once), and a failed-twice question whose tries were
  // own faults loses its cause, so the step is tried again under the new code.
  if (event.kind === "health-changed" && event.layer === "harness" && event.healthy) {
    items.push(...(await d.itemsWaitingOn(db, INFRA_LAYERS.map((ref) => ({ kind: "infra" as const, ref })))));
    items.push(...(await d.itemsWithOpenQuestion(db, "failed-twice")));
  }
  const seen = new Set<string>();
  const out: Reduced[] = [];
  for (const item of items) {
    const id = itemId(item);
    if (seen.has(id)) continue;
    seen.add(id);
    // The registered poll of an autorepin's upstream: GitHub is read here, before the step's write transaction.
    const pins = event.kind === "time-due" ? await d.readPins(db, item) : undefined;
    out.push(await step(db, item, event.at, null, event.kind, d, pins));
  }
  return out;
}

/** Applies one item event to its item in one transaction. An event whose key was applied before changes nothing. */
export async function reduceItem(db: Db, event: ItemEvent, deps?: Partial<ReduceDeps>): Promise<Reduced> {
  return await step(db, event.item, event.at, event, event.kind, depsOf(deps));
}

/** Re-runs next() for one item with no new event (re-checks and the sweep). `event` names the re-check in the history line. */
export async function recheckItem(db: Db, item: ItemKey, at: string, cause: "recheck" | "sweep", o?: { event?: EventKind; deps?: Partial<ReduceDeps> }): Promise<Reduced> {
  return await step(db, item, at, null, cause === "sweep" ? "sweep" : (o?.event ?? "time-due"), depsOf(o?.deps));
}

// ---- the pure part --------------------------------------------------------------------------------------------------------

const LIVE: TaskState[] = ["queued", "running"];

/** Events whose step can set the merge goal, so freshness is read before it whatever the row's goal. */
const MAY_MERGE: readonly EventKind[] = ["command", "answer", "auto-eligible"];

/**
 * Item events that most often change nothing (a reading of what next() read already, a comment from someone the item does
 * not wait on): like a re-check, their step runs first on a read snapshot and takes the write lock only when it writes.
 */
const READ_FIRST: readonly EventKind[] = ["checks-changed", "mergeable-changed", "comment", "files-read", "review-submitted", "draft-changed", "base-changed", "links-changed"];

type TaskMove = { id: number; from: TaskState[]; patch: Parameters<typeof taskData.moveTask>[3] };

/** What an event does before next() runs: the row's new intent and the writes that go with it. */
export type Intent = {
  row: ItemRow;
  /** Tasks to insert (a person's do, ask, autorepin). */
  tasks: TaskSpec[];
  /** `all`: every live task except a post-merge review; else these task ids. */
  cancel: "all" | number[];
  moves: TaskMove[];
  /** Questions a task's end opens (needs-decision, cannot); the first is asked. */
  asks: Ask[];
  /**
   * A task's second failed try, as its failed-twice question (design 3.5); `own`: every try failed for AutoCraft's own fault. The
   * retry rule only records it; the reducer asks it after next() (step 3), except where next() routes the failure itself.
   */
  failedTwice?: { ask: Ask; own: boolean };
  effects: Effect[];
  /** The history line, when the event has one of its own (a command's confirmation). */
  line: string | null;
  /** The merge call returned merged, with this commit: the item is merged whatever the mirror says yet. */
  merged: string | null;
  /** The event was refused or read as nothing (an answer to a question that is not open, an ambiguous answer): it changes nothing. */
  refused: string | null;
  /**
   * The failed batch the PR failed alone in at `head` is set aside, so next() reads no failed-alone and the queue tests the PR
   * again: its ci-fix found the failure is not the PR's, or a person answered yes on that ci-fix's failed-twice question.
   */
  release: { batch: number; head: string; by: string; why: string } | null;
};

/** What applyIntent reads beside the row: the facts before the event, and for a run's end its task and how the run ended. */
export type ApplyCtx = {
  facts: Facts | null;
  task?: Task | null;
  end?: RunEnd | null;
  /** For a run's end: the task's start head was accepted (I8). Absent: only when it is the row's accepted head itself. */
  startAccepted?: boolean;
  /** For a run's end: the task's progress stops before this run (src/data/task/stops.ts). Absent: none. */
  stops?: taskData.TaskStops | null;
  /** For an answer: the task its question's cause names (a failed-twice question's task). */
  causeTask?: Task | null;
  /**
   * For someone else's push: the heads of our own pushes the new head lies under (the accepted head among them), when the
   * branch went back under the accepted head (a force-push of a stale branch); null or absent otherwise.
   */
  dropped?: readonly string[] | null;
  /** For a command or an answer: the tracked repos, which an autorepin's target is read against (TaskTrigger.upstream). */
  tracked?: readonly string[];
  fns?: PureFns;
};

/** The pure functions of other modules applyIntent calls (the real ones unless a test passes its own). */
type PureFns = Pick<ReduceDeps, "applyCommands" | "retryRule">;

const blank = (row: ItemRow): Intent => ({ row, tasks: [], cancel: [], moves: [], asks: [], effects: [], line: null, merged: null, refused: null, release: null });

/** The intent an event changes on the row (commands, answers, outcomes, pushes), before next() runs. Pure. */
export function applyEvent(row: ItemRow, event: ItemEvent, ctx: ApplyCtx = { facts: null }): ItemRow {
  return applyIntent(row, event, ctx).row;
}

/** The longest note text a notice quotes. */
const NOTE_NOTICE_CHARS = 1000;

/** The row's new intent and the task, question and effect writes one event makes. Pure. */
export function applyIntent(row0: ItemRow, event: ItemEvent, ctx: ApplyCtx): Intent {
  const it = blank({ ...row0 });
  const row = it.row;
  const f = ctx.facts;
  const fns = ctx.fns ?? REDUCE_DEPS;
  const author = f?.github.author ?? null;
  // A stale refusal is about the default branch, not the PR's checks or mergeability: it stays until the head moves or a merge starts.
  const clearable = () => { if (row.mergeRefused?.canClear && !row.mergeRefused.stale) row.mergeRefused = null; };
  switch (event.kind) {
    case "opened": case "run-claimed": case "sweep": case "migrated": case "effect-failed": case "message":
      break;
    // A reading's reply goes back to the surface the message came from when that surface takes late replies (Discord), once per
    // message: only the first item's reply carries the target.
    case "reply": {
      const to = event.replyTo;
      if (to && (to.via === "discord" || to.via === "agent" || to.via === "dashboard")) {
        it.effects.push({
          item: event.item, as: null, key: `message-reply-to:${itemId(event.item)}:${event.to}`, kind: "reply", via: to.via, ref: to.ref, body: event.text,
          ...(to.items ? { items: to.items } : {}), ...(to.follow ? { follow: to.follow } : {}),
        });
      }
      break;
    }
    // A note goes to each person it names as a notice; nothing runs.
    case "note":
      for (const login of event.to) {
        const text = t("{login} wrote to you on {ref}: {text}", { login: event.by.login, ref: itemId(event.item), text: event.text.length > NOTE_NOTICE_CHARS ? `${event.text.slice(0, NOTE_NOTICE_CHARS)}…` : event.text });
        it.effects.push({ item: event.item, as: null, key: `note:${itemId(event.item)}:${event.key ?? event.at}:${login.toLowerCase()}`, kind: "notify", login, text });
      }
      break;
    // A refusal for a draft or another base clears once the PR is marked ready or retargeted.
    case "draft-changed": case "base-changed":
      clearable();
      break;
    case "head-moved": {
      row.triesSince = event.at;
      if (row.mergeRefused && row.mergeRefused.head !== event.head) row.mergeRefused = null;
      if (row.mergeStarted && row.mergeStarted.head !== event.head) row.mergeStarted = null;
      if (!event.own) {
        if (row.authorAsk && event.pusher !== null && event.pusher === author && event.at > row.authorAsk.at) row.authorAsk = null;
        // Someone else's push: a pushing task works from a head that is gone, and a review of the old head says nothing of the new.
        for (const t of liveList(f)) {
          if (t.headAtStart === event.head) continue;
          if (t.pushes || (t.kind === "review" && t.scope !== "post-merge")) it.moves.push(cancelMove(t.id, event.at));
        }
        // The branch went back under our own pushes: the new head is accepted, as it was before them, and the parts those
        // pushes fixed are planned again. Otherwise the accepted head would stay ahead of a mirror that has synced already.
        const dropped = new Set(ctx.dropped ?? []);
        if (dropped.size && row.kind === "pr") {
          const from = row.acceptedHead;
          row.acceptedHead = event.head;
          const again = row.parts.filter((p) => p.state === "fixed" && p.fixedAt !== undefined && dropped.has(p.fixedAt)).map((p) => p.n);
          if (again.length) row.parts = row.parts.map((p) => (again.includes(p.n) ? { ...p, state: "planned", fixedAt: undefined } : p));
          it.line = `${event.pusher ?? "Someone"} pushed ${short(event.head)}, under our push ${short(from)}: the branch went back${again.length ? `; part${again.length > 1 ? "s" : ""} ${again.join(", ")} planned again` : ""}`;
        }
      }
      clearable();
      break;
    }
    case "checks-changed":
      clearable();
      break;
    case "mergeable-changed": case "review-submitted": {
      clearable();
      // A refusal only a person can clear (a required human review) goes when a reviewer approves or GitHub's mergeability
      // changes (design 6.2): next() offers the merge again, and the mechanics refuse once more if the rule still holds.
      const r = row.mergeRefused;
      const approval = event.kind === "mergeable-changed" || event.state.toUpperCase() === "APPROVED";
      if (r && !r.canClear && !r.missingToken && approval) row.mergeRefused = null;
      break;
    }
    case "comment":
      if (row.authorAsk && event.author === author && event.at > row.authorAsk.at) row.authorAsk = null;
      break;
    case "merged":
      row.mergeStarted = null;
      row.requests = [];
      break;
    case "closed":
      row.requests = [];
      break;
    case "permissions-granted":
      // The push GitHub refused for the identity's permissions is tried again: its failed-twice or cannot-push question's
      // cause is gone (causeHolds counts tries and reads cannot-push from triesSince).
      row.triesSince = event.at;
      break;
    case "reopened":
      Object.assign(row, { goal: null, fullReview: false, started: null, approved: null, authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null, mergeRefused: null, parked: null, triesSince: event.at });
      it.cancel = "all";
      break;
    case "auto-eligible": {
      // The automatic rule takes up only a PR some runner opted in for the repo can review now; otherwise it stays idle
      // (design 2.4, 10.4). Its head is the one the rule judged, so check 11's final review covers it, not a delta review.
      const head = headOf(f);
      if (row.kind === "pr" && head !== null && ruleTakesUp(f?.runner.review) && row.state === "idle" && row.goal === null && row.parked === null) {
        const by = { login: AUTO_RULE, at: event.at, via: "auto" as const };
        Object.assign(row, { goal: "merge", fullReview: false, started: by, approved: by, acceptedHead: head });
      }
      break;
    }
    case "command": {
      const applied = commandsAt(fns, row, event.commands, event.by, f, { question: f?.question ?? null, seenHead: f?.kind === "pr" ? event.head ?? null : null, tracked: ctx.tracked });
      const answered = !!f?.question && answersQuestion(event.commands);
      return commandIntent(it, applied, event.at, `${event.by.login}: ${applied.line}`, answered);
    }
    case "answer": {
      const q = f?.question ?? null;
      if (!q || q.id !== event.questionId) return { ...it, row: row0, refused: `${event.by.login} answered a question that is not open: ${event.text}` };
      if (event.commands === null) return { ...it, row: row0, refused: `${event.by.login} answered: ${event.text} (not clear; nothing runs)` };
      const applied = commandsAt(fns, row, event.commands, event.by, f, { question: q, seenHead: f?.kind === "pr" ? event.head ?? null : null, tracked: ctx.tracked });
      const out = commandIntent(it, applied, event.at, `${event.by.login} answered: ${applied.line}`, true);
      // A yes (or merge) on a failed-twice question of a ci-fix for a batch the PR failed alone in: batch it again, since the
      // same ci-fix at the same head would find the same nothing.
      const batch = q.kind === "failed-twice" && q.cause.kind === "failed-twice" && q.cause.task === "ci-fix" && ctx.causeTask?.id === q.cause.taskId ? ctx.causeTask.trigger.failedBatch : undefined;
      const yes = event.commands.every((c) => c.word === "yes" || c.word === "merge");
      // A yes on a merge refusal only a person can clear: they cleared it, so the merge is tried again.
      if (yes && q.cause.kind === "cannot" && q.cause.rule === "human-review" && out.row.mergeRefused && !out.row.mergeRefused.canClear) out.row = { ...out.row, mergeRefused: null };
      if (batch && yes && f?.kind === "pr" && f.merge.failedAlone?.batch === batch.id) {
        out.release = { batch: batch.id, head: f.github.head, by: event.by.login, why: `${event.by.login} answered: ${event.text}` };
      }
      return out;
    }
    case "run-ended": {
      const task = ctx.task;
      const end = ctx.end;
      if (!task || !end || !LIVE.includes(task.state)) break;
      onRunEnd(it, task, end, triesOf(f, task), event.at, fns, ctx.startAccepted ?? (task.headAtStart !== null && task.headAtStart === row0.acceptedHead), ctx.stops ?? NO_STOPS);
      // A ci-fix for a batch the PR failed alone in that found nothing of the PR's to fix (notThePrs, or nothing to do): the
      // batch is set aside once per head (no ci-fix try counted at it before), so the queue tests the PR again. A second one
      // at the head counts as the failed try that asks.
      const batch = task.kind === "ci-fix" ? task.trigger.failedBatch : undefined;
      if (batch && end.end === "outcome" && end.outcome === "nothing-to-do" && f?.kind === "pr" && f.merge.failedAlone?.batch === batch.id
        && task.headAtStart === f.github.head && triesOf(f, task).work === 0) {
        it.release = { batch: batch.id, head: f.github.head, by: "core", why: end.result?.notThePrs ? "the CI fix found the failure is not the PR's" : "the CI fix found nothing to fix" };
      }
      break;
    }
    case "run-lost": {
      const task = ctx.task;
      if (!task || !LIVE.includes(task.state)) break;
      onRunEnd(it, task, { end: "infra", layer: event.layer, error: event.error }, triesOf(f, task), event.at, fns, false, ctx.stops ?? NO_STOPS);
      break;
    }
    case "merge-event": {
      const m = event.event;
      switch (m.kind) {
        case "merge-started":
          row.mergeStarted = { head: m.head, at: event.at, call: m.call };
          row.mergeRefused = null;
          break;
        case "merged":
          row.mergeStarted = null;
          row.mergeQueued = null;
          row.mergeRefused = null;
          row.requests = [];
          it.merged = m.sha;
          break;
        case "refused":
          row.mergeStarted = null;
          row.mergeRefused = {
            head: m.head, at: event.at, reason: m.reason, canClear: m.canClear, missingToken: !!m.missingToken,
            ...(m.retryAt ? { retryAt: m.retryAt } : {}), ...(m.stale ? { stale: true } : {}), ...(m.main !== undefined ? { main: m.main } : {}),
            ...(m.required?.length ? { required: m.required } : {}), ...(m.conflict ? { conflict: m.conflict } : {}),
          };
          break;
        case "left-batch": case "failed-alone":
          if (row.mergeStarted?.call.by === "batch" && row.mergeStarted.call.batch === m.batch) row.mergeStarted = null;
          break;
        case "joined-batch": case "behind-car":
          break;
      }
      break;
    }
  }
  return it;
}

/**
 * A command's intent. The tries window restarts (design 3.5: a new instruction or an answer resets the counts) only when
 * the commands change the work: an answer, a pushing task, or any intent but the weight. A weight, a read-only task (an
 * `ask`: a question about the item is no answer to its open question) or a command that applied nothing keeps it, so the
 * failed tries of the work already running still reach failed-twice and the failed-twice question stays open.
 */
function commandIntent(it: Intent, applied: ReturnType<typeof applyCommands>, at: string, line: string, answered: boolean): Intent {
  const changesWork = answered || applied.tasks.some((s) => s.pushes) || applied.cancel === "all" || applied.cancel.length > 0 || applied.effects.length > 0
    || intentOf(applied.row) !== intentOf(it.row);
  const row = changesWork ? { ...applied.row, triesSince: at } : applied.row;
  if (applied.cancel === "all") row.requests = [];
  return { ...it, row, tasks: applied.tasks, effects: applied.effects, cancel: applied.cancel, line };
}

/** The row's intent a command can change, without the weight and the head the person saw. */
const intentOf = ({ weight: _w, seenHead: _s, ...rest }: ItemRow): string => JSON.stringify(rest);

/**
 * applyCommands at the head the commands work from. While our push is ahead of the mirror (next() waits for the mirror) that
 * is the accepted head, not the mirror's head under it: a task they queue is seeded with our push, and a goal they start keeps
 * the accepted head rather than moving it back under our push to the head the mirror shows.
 */
function commandsAt(fns: PureFns, row: ItemRow, commands: Parameters<typeof applyCommands>[1], by: Parameters<typeof applyCommands>[2], f: Facts | null, o: { question: Question | null; seenHead: string | null; tracked?: readonly string[] }): ReturnType<typeof applyCommands> {
  const under = f?.kind === "pr" && f.review.aheadOfMirror === true && row.acceptedHead !== null ? f.github.head : null;
  const head = under !== null ? row.acceptedHead : headOf(f);
  const applied = fns.applyCommands(row, commands, by, {
    question: o.question, head, seenHead: o.seenHead, live: f?.live ?? { pushing: null, readOnly: [] }, author: f?.github.author ?? null,
    linked: f?.links?.waitsOn.map((l) => ({ item: l.item, head: l.head })) ?? [], ...(o.tracked ? { tracked: o.tracked } : {}),
  });
  if (under === null || applied.row.acceptedHead !== under) return applied;
  return { ...applied, row: { ...applied.row, acceptedHead: row.acceptedHead } };
}

const headOf = (f: Facts | null): string | null => (f ? (f.kind === "pr" ? f.github.head : f.github.defaultHead) : null);

function liveList(f: Facts | null): Task[] {
  if (!f) return [];
  return [...(f.live.pushing ? [f.live.pushing.task] : []), ...f.live.readOnly.map((l) => l.task)];
}

const cancelMove = (id: number, at: string): TaskMove => ({ id, from: LIVE, patch: { state: "cancelled", at } });

function triesOf(f: Facts | null, task: Task): Tries {
  const key = triesKey(task);
  return (key && f?.tries[key]) || resetTries(task.headAtStart, f?.row.triesSince ?? null);
}

const short = (sha: string | null) => (sha ? sha.slice(0, 7) : "the head");

const NO_STOPS: taskData.TaskStops = { wentOn: 0, pending: null };

/** `startAccepted`: the task's start head was accepted, so a push from it moves the accepted head (I8). `stops`: the task's progress stops before this run. */
function onRunEnd(it: Intent, task: Task, end: RunEnd, tries: Tries, at: string, fns: PureFns, startAccepted: boolean, stops: taskData.TaskStops): void {
  const row = it.row;
  const done = (outcome: Task["outcome"], result: TaskResult | null, pushedHead: string | null = null, extra: { tries?: number } = {}) =>
    it.moves.push({ id: task.id, from: LIVE, patch: { state: "done", at, outcome, result, pushedHead, ...extra } });
  if (end.end === "infra" || end.end === "stopped" || end.end === "fault" || end.outcome === "failed") {
    if (end.end === "outcome" && end.cannot) {
      // A failed end counts as a work try, as every failed end does (triesAt sums `tries`).
      done("failed", { ...(end.result ?? { summary: end.why }), cannot: end.cannot }, null, { tries: task.tries + 1 });
      if (!fixStops(row, task, { kind: "cannot", triesLeft: tries.work + 1 < WORK_TRIES_MAX })) return;
      it.asks.push({ kind: "cannot", text: cannotText(end.cannot), recommendation: [], cause: { kind: "cannot", head: task.headAtStart, rule: end.cannot.rule, detail: end.cannot.detail, taskId: task.id } });
      return;
    }
    retry(it, task, end, tries, at, fns, stops);
    return;
  }
  const result = end.result;
  switch (end.outcome) {
    case "pushed": {
      const head = end.pushedHead ?? null;
      done("pushed", result, head);
      // A push from a head nobody accepted (a person's do after an author's push) leaves the accepted head, so check 8 still
      // reviews the author's commits. A delta review queued for them stays: it reviews up to its own start head, and this
      // push on top of that head is reached by our own pushes.
      if (head && row.kind === "pr" && task.kind !== "implement" && startAccepted) row.acceptedHead = head;
      const fixed = fixedBy(task, result);
      if (fixed.size) row.parts = row.parts.map((p) => (fixed.has(p.n) && p.state !== "dropped" ? { ...p, state: "fixed", fixedAt: head ?? undefined } : p));
      if (result.openedPr !== undefined && row.kind === "issue") row.prNumber = result.openedPr;
      if (result.reply) postReply(it, task, result, result.reply);
      break;
    }
    case "replied": {
      done("replied", result);
      // A post-merge review's findings are filed as issues (postMergeEffects), not added as parts of the merged row.
      if (!(task.kind === "review" && task.scope === "post-merge")) addFindings(row, task, result, result.recommendation);
      if (task.kind === "review" && task.scope === "delta") {
        if (result.accepted === true) row.acceptedHead = task.headAtStart;
        else if (result.accepted === false && !result.question) {
          it.asks.push({
            kind: "author-work",
            text: `The commits after ${short(row.acceptedHead)} were not accepted: ${result.summary}`,
            recommendation: [{ word: "ask-author" }],
            cause: { kind: "author-work", head: task.headAtStart ?? "", from: task.trigger.from ?? row.acceptedHead ?? "", taskId: task.id },
          });
        }
      }
      if (result.reply) postReply(it, task, result, result.reply);
      break;
    }
    case "nothing-to-do": {
      done("nothing-to-do", result);
      // A fix that found its parts already made at this head marks them fixed there, as a push would.
      const fixed = result.fixedParts?.length ? fixedBy(task, result) : new Set<number>();
      if (fixed.size) row.parts = row.parts.map((p) => (fixed.has(p.n) && p.state !== "dropped" ? { ...p, state: "fixed", fixedAt: task.headAtStart ?? undefined } : p));
      // A person's do or ask that changed nothing still answers them: its reply, or else its summary.
      const body = result.reply ?? (task.kind === "do" ? result.summary : null);
      if (body) postReply(it, task, result, body);
      break;
    }
    case "needs-decision": {
      done("needs-decision", result);
      // A full review's recommended fixes are planned before the question; the answer's commands (drop, close, hold) still win.
      addFindings(row, task, result, result.recommendation);
      const q = result.question;
      const text = q?.text ?? result.summary;
      const cause = q?.kind === "author-work"
        ? { kind: "author-work" as const, head: task.headAtStart ?? "", from: task.trigger.from ?? row.acceptedHead ?? "", taskId: task.id }
        : { kind: "decision" as const, head: task.headAtStart, taskId: task.id };
      it.asks.push({ kind: q?.kind ?? "decision", text, recommendation: q?.recommendation ?? [], options: q?.options, cause });
      if (result.reply) postReply(it, task, result, result.reply);
      break;
    }
  }
  // A fix that made no progress while its parts stay planned counts as a failed try, and step() asks at the second.
  if (task.kind === "fix" && taskData.endsWithoutProgress(task, end.outcome, result) && fns.retryRule(tries, { end: "trigger-holds" }, at).type === "failed-twice") fixStops(row, task, { kind: "stalled" });
}

/**
 * The question a person-only blocker found by a task asks: what blocks, why only a person can change it, and what to do. A
 * task finds only a protected file (design 5.2); its detail is the path, or the gate's reason when no path was named.
 */
function cannotText(c: CannotBlock): string {
  // A workflow change on a fork names its own way out: edits by maintainers do not let an app push it.
  if (c.rule === "fork-workflows") return `AutoCraft cannot push to this pull request's branch: ${c.detail}. AutoCraft goes on at the new head.`;
  if (c.rule === "cannot-push") return `AutoCraft cannot push to this pull request's branch: ${c.detail}. The author can allow edits by maintainers, or a person pushes the change; AutoCraft goes on at the new head.`;
  if (c.rule !== "protected-file") return c.detail;
  const what = /\s/.test(c.detail) ? `The change needs a protected file (${c.detail})` : `The change needs ${c.detail}, a protected file`;
  return `${what}. CI workflows, build scripts, toolchain files, agent instructions, licence and ownership files are protected: only a person may change them. Change the file on GitHub yourself, or answer with instructions that avoid it.`;
}

/** A task's reply: a comment on the item, with the task's kind and model for the note line, and the same text on the surface that asked. */
function postReply(it: Intent, task: Task, result: TaskResult, body: string): void {
  const item = it.row.item;
  it.effects.push({ item, as: null, key: `task-reply:${itemId(item)}:${task.id}`, kind: "comment", body, note: { kind: task.kind, model: result.model ?? null } });
  const to = task.trigger.replyTo;
  if (to && (to.via === "discord" || to.via === "agent" || to.via === "dashboard")) {
    it.effects.push({ item, as: null, key: `task-reply-to:${itemId(item)}:${task.id}`, kind: "reply", via: to.via, ref: to.ref ?? null, body });
  }
}

/**
 * The one retry rule applied to the task: a fresh try, a backoff, a queued task held by an infra wait, or failed-twice. An
 * infra end or an own fault while the task's next run is to go on from a progress stop (`stops.pending`) keeps the task's
 * session, so the run after the wait still goes on from that stop's workspace.
 */
function retry(it: Intent, task: Task, end: FailedEnd | InfraEnd | StoppedEnd | FaultEnd, tries: Tries, at: string, fns: PureFns, stops: taskData.TaskStops): void {
  const d: RetryDecision = fns.retryRule(tries, end, at, stops.wentOn);
  // A progress stop that does not go on counts as a failed work try (the retry rule's `why` names it).
  const work = end.end === "outcome" || end.end === "stopped";
  const keepSession = (end.end === "infra" || end.end === "fault") && stops.pending !== null;
  const requeue = (patch: Omit<TaskMove["patch"], "state" | "at">) => it.moves.push({ id: task.id, from: LIVE, patch: { state: "queued", at, ...(!keepSession && { sessionId: null }), ...patch } });
  const failedTry = () => ({ state: "done" as const, at, outcome: "failed" as const, result: end.end === "outcome" ? (end.result ?? { summary: end.why }) : { summary: end.error }, tries: task.tries + (work ? 1 : 0) });
  switch (d.type) {
    case "continue":
      // The same try goes on in the stopped run's session and workspace (src/task/session.ts continuation), so the session stays bound.
      it.moves.push({ id: task.id, from: LIVE, patch: { state: "queued", at, notBefore: null } });
      break;
    case "retry-now":
      // A harness kind's try gives the same answer again at the same head (a conflicting update conflicts again), so its
      // failure ends the task as a counted try and next() picks what follows: check 13 starts `conflict` (design 5.2).
      if (work && HARNESS_KINDS.includes(task.kind)) {
        it.moves.push({ id: task.id, from: LIVE, patch: failedTry() });
        break;
      }
      requeue({ tries: task.tries + (work ? 1 : 0), notBefore: null });
      break;
    case "backoff":
      requeue({ infraFailures: d.infraFailures, notBefore: d.until });
      break;
    case "infra":
      requeue({ infraFailures: d.infraFailures, notBefore: null });
      break;
    case "fault":
      // AutoCraft's own fault counts as no layer's failure: the task's count stays.
      requeue({ notBefore: null });
      break;
    case "failed-twice":
      // The final failure counts too: the question's cause (two work tries at the head) reads the sum of `tries`.
      it.moves.push({ id: task.id, from: LIVE, patch: failedTry() });
      {
        const own = end.end === "outcome" && end.own === true && (tries.own ?? 0) >= tries.work;
        if (!fixStops(it.row, task, { kind: "failed-twice", own })) break;
        it.failedTwice = { ask: failedTwiceAsk(task, task.id, d.why, own), own };
      }
      break;
  }
}

/**
 * The parts a push marks fixed. A fix task's push passed the push check against its trigger's parts, so those count; the
 * report's `fixedParts` only narrows them (its claims about the diff count for nothing, design 3.1). Other kinds: the report's.
 */
function fixedBy(task: Task, result: TaskResult): Set<number> {
  const claimed = result.fixedParts ?? [];
  const scope = task.kind === "fix" ? task.trigger.parts ?? [] : [];
  if (!scope.length) return new Set(claimed);
  const narrowed = scope.filter((n) => claimed.includes(n));
  return new Set(narrowed.length ? narrowed : scope);
}

/**
 * A review's findings become parts, each numbered as the review's commands name it: the number its prompt gave (`Finding.n`),
 * or after the item's parts for a finding without one, or when a part added since the prompt holds that number (the commands
 * then name it by the number the prompt gave). On an item approved for merge the blocking ones are planned, and so is what a
 * full review's recommendation (`rec`) names for fixing (`fix <n…>`, or `fix-up` for every finding and listed part): those that
 * do not block are `recommended`. The rest are listed.
 */
function addFindings(row: ItemRow, task: Task, result: TaskResult, rec?: TaskResult["recommendation"]): void {
  const approved = row.goal === "merge" && row.approved !== null;
  const fixes = approved && rec ? rec.commands.flatMap((c) => (c.word === "fix" ? [c.parts] : [])) : [];
  const named = new Set(fixes.flatMap((p) => p ?? []));
  const recommends = (n: number) => fixes.includes(null) || named.has(n);
  const plan = (p: Part): Part => ({ ...p, state: "planned", ...(!p.blocking && { recommended: true as const }) });
  const before = new Set(row.parts.map((p) => p.n));
  if (fixes.length) row.parts = row.parts.map((p) => (p.state === "listed" && recommends(p.n) ? plan(p) : p));
  if (!result.findings?.length) return;
  const known = new Set(row.parts.filter((p) => p.state !== "dropped").map((p) => `${p.title}\u0000${p.file ?? ""}\u0000${p.line ?? ""}`));
  const taken = new Set(before);
  const free = () => Math.max(0, ...taken) + 1;
  const added: Part[] = [];
  result.findings.forEach((f, i) => {
    const k = `${f.title}\u0000${f.file ?? ""}\u0000${f.line ?? ""}`;
    if (known.has(k)) return;
    known.add(k);
    // The number the commands name it by: the prompt's, else its place after the parts the item had.
    const said = f.n ?? Math.max(0, ...before) + 1 + i;
    const n = taken.has(said) ? free() : said;
    taken.add(n);
    const part: Part = { n, title: f.title, detail: f.detail, source: "review", blocking: f.blocking, ...(f.class && { class: f.class }), file: f.file, line: f.line, ...(f.placement && { placement: f.placement }), taskId: task.id, state: "listed" };
    // Code that belongs upstream is a follow-up, whatever the recommendation says: moving it is not a change to this PR.
    added.push(approved && (f.blocking || (recommends(said) && !f.placement)) ? plan(part) : part);
  });
  if (added.length) row.parts = [...row.parts, ...added];
}

/**
 * A task that stops at this head, and what its fix's recommended parts become: the parts of a fix's scope planned only because the
 * full review recommended them are listed again (follow-ups; the merge goes on), and the return says whether the stop still asks.
 * - `cannot` (only a person can clear what stops it): recommended parts alone ask nothing; beside other parts, a fix with a try
 *   left (`triesLeft`) goes on with those only, so a blocker that needs the file asks then (the file may have been needed only
 *   for a part now listed).
 * - `failed-twice`: asks about the other parts only. AutoCraft's own fault (`own`) is tried again under new code (Tries.own), so
 *   its recommended parts stay planned and it asks.
 * - `stalled` (no progress a second time while the parts stay planned): lists them; step() asks.
 */
function fixStops(row: ItemRow, task: Task, stop: { kind: "cannot"; triesLeft: boolean } | { kind: "failed-twice"; own: boolean } | { kind: "stalled" }): boolean {
  if (stop.kind === "failed-twice" && stop.own) return true;
  const { listed, others } = listRecommended(row, task);
  if (stop.kind === "cannot") return !(listed && (!others || stop.triesLeft));
  return !(listed && !others);
}

/** Lists again the planned recommended parts of a fix's scope. `listed`: it listed some; `others`: other parts of its scope stay planned. */
function listRecommended(row: ItemRow, task: Task): { listed: boolean; others: boolean } {
  if (task.kind !== "fix") return { listed: false, others: false };
  const scope = new Set(task.trigger.parts ?? []);
  let listed = false, others = false;
  row.parts = row.parts.map((p) => {
    if (!scope.has(p.n) || p.state !== "planned") return p;
    if (!p.recommended) { others = true; return p; }
    listed = true;
    const { recommended: _r, ...rest } = p;
    return { ...rest, state: "listed" };
  });
  return { listed, others };
}

/** The state and wait the row takes for a next() result. A wait on the same kind and ref keeps its `since`. Pure. */
export function stateOf(n: Next, row: ItemRow): { state: State; wait: Wait | null } {
  switch (n.type) {
    case "start-task": return n.hold === "harness" ? { state: "working", wait: null } : { state: "waiting", wait: keepSince(n.hold, row.wait) };
    case "merge": return { state: "waiting", wait: keepSince(n.hold, row.wait) };
    case "wait": return { state: "waiting", wait: keepSince(n.wait, row.wait) };
    case "ask": return { state: "asking", wait: null };
    case "done": return { state: n.state, wait: null };
  }
}

function keepSince(w: Wait, prev: Wait | null): Wait {
  return prev && prev.kind === w.kind && prev.ref === w.ref ? ({ ...w, since: prev.since } as Wait) : w;
}

/** The Next a row's current state stands for, for a step that changes nothing. */
function nextOfRow(row: ItemRow, why: string): Next {
  if (row.state === "waiting" && row.wait) return { type: "wait", wait: row.wait, effects: [], why };
  const state = row.state === "waiting" ? "idle" : row.state;
  return { type: "done", state, why };
}

const sameWait = (a: Wait | null, b: Wait | null) => (a === null || b === null ? a === b : a.kind === b.kind && a.ref === b.ref);

function sameRow(a: ItemRow, b: ItemRow): boolean {
  const strip = ({ version: _v, updatedAt: _u, ...rest }: ItemRow) => rest;
  return JSON.stringify(strip(a)) === JSON.stringify(strip(b));
}

const sameSpec = (a: TaskSpec, b: TaskSpec) =>
  a.kind === b.kind && a.scope === b.scope && a.instruction === b.instruction && a.requestedBy?.login === b.requestedBy?.login && a.requestedBy?.at === b.requestedBy?.at;

function viaOf(event: ItemEvent | null): Via | null {
  if (!event) return null;
  if (event.kind === "command" || event.kind === "answer" || event.kind === "message" || event.kind === "note") return event.by.via;
  if (event.kind === "auto-eligible") return "auto";
  if (event.kind === "migrated") return "migration";
  return null;
}

// ---- the transaction ------------------------------------------------------------------------------------------------------

/** Thrown by a write seam in a re-check's read-only run (`dryDeps`): the step writes, so it runs again under the write lock. */
const WOULD_WRITE = new Error("core: the re-check writes");

/** The seams that write. In a re-check's run on a read snapshot each throws WOULD_WRITE instead. */
const WRITES = ["ensureItemRow", "writeItemRow", "insertEventLine", "insertTask", "moveTask", "insertRun", "answer", "ask", "withdraw", "enqueue",
  "onMainCi", "tripForPostMerge", "liftMergeBreakers", "emit", "releaseFailedBatch", "stopTasks", "endItemSessions"] as const satisfies readonly (keyof ReduceDeps)[];

function dryDeps(d: ReduceDeps): ReduceDeps {
  const refuse = () => Promise.reject(WOULD_WRITE);
  return { ...d, ...Object.fromEntries(WRITES.map((k) => [k, refuse])) } as ReduceDeps;
}

/**
 * One reducer step for one item: lock the row, load its facts, apply the event (none for a re-check), call next(), and
 * write the state, the event line and the effects, all in one write transaction (I2, I9). A state change sends
 * `item-moved` for the items that wait on this one, after the commit.
 *
 * A re-check (no event) or a READ_FIRST event first runs on a read snapshot, without the write lock: most of them (the sweep,
 * re-check keys, due waits, repeated CI readings) change nothing, and those end there. One that would write runs again in the write transaction, on facts read there.
 */
async function step(db: Db, item: ItemKey, at: string, event: ItemEvent | null, lineKind: EventKind, d: ReduceDeps, pins?: ReadonlyMap<string, string | null>, again = true): Promise<Reduced> {
  // An event applied before changes nothing (a reading sent again, an inbox row left behind): found by one read outside a
  // transaction, it ends here, before the prefetches and the write lock; only then is the row read, for the answer. The locked
  // run checks again for one applied in between.
  const known = event && !db.inTransaction() ? eventKeyOf(event) : null;
  if (known && (await d.eventApplied(db, item, known).catch(() => false))) {
    const seen = await db.read(() => d.lockItemRow(db, item)).catch(() => null);
    if (seen) {
      noteStep(lineKind, "applied", false);
      return { item, before: seen.state, after: seen.state, next: nextOfRow(seen, "the event was applied before"), changed: false, line: null };
    }
  }
  // Freshness reads git: before the transaction here, or, inside a caller's transaction (the migration), by that caller.
  const tried = db.inTransaction() ? [] : await d.prefetchFreshness(db, item, { mayMerge: event !== null && MAY_MERGE.includes(event.kind) });
  // So does the sensitive-content check of a rule-approved head (GitHub); a step inside a caller's transaction reads it unread.
  if (!db.inTransaction()) await d.prefetchSensitive(db, item, { ruleMayApprove: event?.kind === "auto-eligible" });
  // And a red head's failed logs and unseen workflow diffs (GitHub, git): the transaction holds only database work.
  const headRead = await d.prefetchReads(db, item);
  const missed: FreshWant[] = [];
  const later = new Map<string, () => Promise<unknown>>();
  const factsDeps = {
    ...(pins?.size ? { pins } : {}), freshRead: tried, freshMissed: (w: FreshWant) => { missed.push(w); },
    headRead, readLater: (k: string, read: () => Promise<unknown>) => { if (!later.has(k)) later.set(k, read); },
  };
  // After the commit, outside the transaction: what the facts missed is read, and once it lands the item is reduced again.
  const after = async () => {
    const fresh = missed.length > 0 && (await d.fetchFreshness(missed, tried));
    for (const read of later.values()) await read().catch(() => undefined);
    if ((fresh || later.size > 0) && again) await step(db, item, at, null, "checks-changed", d, undefined, false);
  };
  let appliedBefore = false;
  // The step's body, in its transaction: the write transaction, or a re-check's read snapshot with `dryDeps`.
  const apply = async (d: ReduceDeps): Promise<Reduced> => {
    const key = event ? eventKeyOf(event) : null;
    let row = await d.lockItemRow(db, item);
    let created = false;
    if (!row) {
      if (!event) return { item, before: null, after: "idle", next: { type: "done", state: "idle", why: "the item has no row" }, changed: false, line: null };
      const kind = event.kind === "opened" ? event.itemKind : await d.itemKindOf(db, item);
      if (!kind) return { item, before: null, after: "idle", next: { type: "done", state: "idle", why: "the mirror does not have the item" }, changed: false, line: null };
      await d.ensureItemRow(db, item, kind, at);
      row = await d.lockItemRow(db, item);
      if (!row) throw new Error(`core: no item_state row for ${itemId(item)} after creating it`);
      created = true;
    }
    const original = row;
    const unchanged = (why: string): Reduced => ({ item, before: original.state, after: original.state, next: nextOfRow(original, why), changed: false, line: null });
    if (key && (await d.eventApplied(db, item, key))) { appliedBefore = true; return unchanged("the event was applied before"); }
    const facts0 = await d.loadFacts(db, item, at, factsDeps);
    if (!facts0) return unchanged("the item is not in the mirror or its repo is not tracked");

    // 1. The event's intent.
    let task: Task | null = null;
    let end: RunEnd | null = null;
    if (event?.kind === "run-ended" || event?.kind === "run-lost") task = await d.loadTask(db, event.taskId);
    if (event?.kind === "run-ended") end = (await d.loadRun(db, event.runId))?.end ?? null;
    const stops = task && (event?.kind === "run-ended" || event?.kind === "run-lost") ? await d.taskStops(db, task.id, event.runId) : null;
    const dropped = event?.kind === "head-moved" && !event.own && original.kind === "pr" ? await d.droppedPushes(db, original, event.head) : null;
    let startAccepted: boolean | undefined;
    if (task?.headAtStart && end?.end === "outcome" && end.outcome === "pushed" && original.kind === "pr") {
      startAccepted = task.headAtStart === original.acceptedHead || (await d.headAccepted(db, original, task.headAtStart));
    }
    const q0 = facts0.question;
    const causeTask = event?.kind === "answer" && q0?.id === event.questionId && q0.cause.kind === "failed-twice" ? await d.loadTask(db, q0.cause.taskId) : null;
    const tracked = event?.kind === "command" || event?.kind === "answer" ? await d.trackedRepos(db) : undefined;
    let it = event ? applyIntent(original, event, { facts: facts0, task, end, startAccepted, stops, causeTask, dropped, fns: d, ...(tracked ? { tracked } : {}) }) : blank(original);
    let wrote = false;
    if (event?.kind === "answer" && !it.refused) {
      const answered = await d.answer(db, event.questionId, event.by, event.text, event.commands ?? []);
      if (answered) wrote = true;
      else it = { ...blank(original), refused: `${event.by.login} answered a question that was answered already: ${event.text}` };
    }
    const notes: string[] = [];
    let row1 = it.row;
    // A merge call the mechanics no longer carry: back in the queue (next() reads inFlight null).
    if (facts0.kind === "pr" && original.mergeStarted && row1.mergeStarted === original.mergeStarted && !facts0.merge.inFlight && it.merged === null) {
      row1 = { ...row1, mergeStarted: null };
      notes.push("the merge call was lost; back in the merge queue");
    }

    // 2. Its writes, before next() reads the facts again.
    const live = liveList(facts0);
    const cancelIds = it.cancel === "all" ? live.filter((t) => !(t.kind === "review" && t.scope === "post-merge")).map((t) => t.id) : it.cancel;
    const cancelled: number[] = [];
    for (const id of cancelIds) if (await d.moveTask(db, id, LIVE, { state: "cancelled", at })) { wrote = true; cancelled.push(id); }
    for (const m of it.moves) if (await d.moveTask(db, m.id, m.from, m.patch)) { wrote = true; if (m.patch.state === "cancelled") cancelled.push(m.id); }
    for (const spec of it.tasks) { await d.insertTask(db, spec, at); wrote = true; }
    if (it.release && (await d.releaseFailedBatch(db, it.release.by, { ...item, head: it.release.head }, it.release.batch, it.release.why))) {
      wrote = true;
      notes.push(`merge batch ${it.release.batch} set aside (${it.release.why}); back in the merge queue`);
    }
    let asked: Question | null = null;
    if (it.asks.length) {
      if (facts0.question && facts0.question.state === "open") await d.withdraw(db, facts0.question, "a newer question replaces it", at);
      asked = await d.ask(db, item, it.asks[0]!, at);
      wrote = true;
    }
    let version = original.version;
    let stored = original;
    if (!sameRow(row1, original)) {
      stored = { ...provisional(row1), updatedAt: at };
      await writeRow(db, d, stored, version);
      version++;
      wrote = true;
    }
    const facts1 = wrote ? await d.loadFacts(db, item, at, factsDeps) : facts0;
    // next() reads the event's row: the stored row's state and wait may be provisional.
    const facts: Facts = withFailedAlone(facts1 ? ({ ...facts1, row: { ...facts1.row, state: row1.state, wait: row1.wait } } as Facts) : { ...facts0, row: row1 }, event);

    // 3. next().
    let n = d.next(facts);
    if (it.merged !== null) n = { type: "done", state: "merged", why: "the merge call returned merged" };
    if (task && end?.end === "outcome" && taskData.endsWithoutProgress(task, end.outcome, end.result ?? null) && n.type === "start-task" && n.task.taskId === undefined && n.task.kind === task.kind) {
      // The task ended without progress (nothing to do, a reply from a pushing kind, a delta review with no verdict), yet its trigger still holds: that counts as a failed try (design 3.4).
      const r = d.retryRule(triesOf(facts0, task), { end: "trigger-holds" }, at);
      if (r.type === "failed-twice") n = { type: "ask", ask: failedTwiceAsk(task, task.id, r.why), why: "no progress twice while its trigger holds" };
    }
    // A task's second failed try asks failed-twice, in the try's own words. A conflict resolved for a merge batch is the exception:
    // next() routes it to the PR's author or the maintainers (check 13), unless AutoCraft's own fault failed it.
    const routed = task?.kind === "conflict" && task.trigger.batchResolve === true && !it.failedTwice?.own;
    if (it.failedTwice && !routed && it.merged === null && !(n.type === "done" && ["merged", "closed", "parked"].includes(n.state))) {
      n = { type: "ask", ask: it.failedTwice.ask, why: "two tries failed at this head" };
    }

    // 4. The result's writes.
    let row2: ItemRow = { ...row1, version };
    const effects: Effect[] = [...it.effects];
    if (task && task.kind === "review" && task.scope === "post-merge" && end?.end === "outcome" && end.outcome === "replied" && original.state === "merged") {
      const filed = await postMergeEffects(db, item, task.id, end.result);
      effects.push(...filed);
      await d.tripForPostMerge(db, item, task.id, end.result, at, new Set(filed.flatMap((e) => (e.key === null ? [] : [e.key]))));
    }
    let queued = row2.mergeQueued;
    let started = false;
    switch (n.type) {
      case "start-task": {
        const spec = n.task;
        const same = spec.taskId === undefined ? liveList(facts).find((t) => t.kind === spec.kind && t.scope === spec.scope && t.headAtStart === spec.headAtStart && t.state === "queued") : undefined;
        let id = spec.taskId ?? same?.id;
        let tries = same?.tries ?? 0;
        if (id === undefined) {
          const inserted = await d.insertTask(db, spec, at);
          id = inserted.id;
          tries = inserted.tries;
          if (spec.requestedBy) {
            const i = row2.requests.findIndex((r) => sameSpec(r, spec));
            if (i >= 0) row2 = { ...row2, requests: row2.requests.filter((_, j) => j !== i) };
          }
          started = true;
        } else if (spec.taskId !== undefined && n.hold === "harness") {
          tries = (await d.loadTask(db, id))?.tries ?? 0;
        }
        if (n.hold === "harness") {
          await d.insertRun(db, { taskId: id, try: tries + 1, runner: null, callId: null, workspaceId: null, claimedAt: at });
          await d.moveTask(db, id, ["queued"], { state: "running", at });
          started = true;
        }
        queued = null;
        break;
      }
      case "merge": {
        const fresh = !queued || queued.head !== n.head || queued.mode !== n.mode;
        if (fresh) {
          queued = { head: n.head, mode: n.mode, at };
          effects.push({ item, as: null, key: `request-merge:${itemId(item)}:${n.head}:${n.mode}:${at}`, kind: "request-merge", head: n.head, mode: n.mode });
        }
        break;
      }
      case "ask": {
        if (facts.question && facts.question.state === "open") await d.withdraw(db, facts.question, n.why, at);
        asked = await d.ask(db, item, n.ask, at);
        queued = null;
        break;
      }
      case "wait":
        effects.push(...n.effects);
        queued = null;
        break;
      case "done":
        queued = null;
        break;
    }
    const { state, wait } = stateOf(n, { ...row2, wait: original.wait });
    if (facts.question && facts.question.state === "open" && n.type !== "ask" && state !== "asking") {
      // New code released its own faults after the question was asked (Facts.released): the tries it named no longer count.
      const q = facts.question;
      const why = q.kind === "failed-twice" && facts.released !== undefined && facts.released > q.askedAt ? `new AutoCraft code tries again what failed for its own fault (${n.why})` : n.why;
      await d.withdraw(db, facts.question, why, at);
      notes.push(`question withdrawn: ${why}`);
    }
    const entering = (s: State) => state === s && original.state !== s;
    if (entering("merged") || entering("closed")) {
      for (const t of liveList(facts)) {
        if (t.kind === "review" && t.scope === "post-merge") continue;
        if (await d.moveTask(db, t.id, LIVE, { state: "cancelled", at })) cancelled.push(t.id);
      }
      row2 = { ...row2, requests: [] };
      // A follow-up issue closing as fixed, or a revert merging, may end a pause of the repo's merges.
      await d.liftMergeBreakers(db, [item.repo]);
    }
    // The branches that held the PR's conflict resolutions for a batch are AutoCraft's own: they go once the PR ended.
    if ((entering("merged") || entering("closed")) && facts.kind === "pr") {
      for (const b of await d.resolutionBranches(db, item)) {
        effects.push({ item, as: null, key: `delete-resolution:${itemId(item)}:${b.remote}:${b.branch}`, kind: "delete-branch", branch: b.branch, remote: b.remote });
      }
    }
    if (entering("merged")) {
      effects.push(...(await d.followUpEffects(db, item, at)));
      const sha = it.merged ?? (event?.kind === "merged" ? event.sha : null) ?? (facts.kind === "pr" ? facts.github.head : null);
      if (sha && (await d.postMergeReviewDue(db, original, sha))) {
        await d.insertTask(db, { item, kind: "review", scope: "post-merge", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: sha }, at);
        started = true;
      }
    }
    if (cancelled.length) await d.stopTasks(db, cancelled, at);
    if (entering("parked") || entering("merged") || entering("closed")) await d.endItemSessions(db, item, at, `${itemId(item)} is ${state}`);
    // The pipeline's account follows whether AutoCraft works the item or it waits on a person.
    const assign = assignmentEffect(item, created ? null : { state: original.state, wait: original.wait, goal: original.goal }, { state, wait, goal: row2.goal }, at);
    if (assign) effects.push(assign);
    // I4: no merge is requested while a question is open.
    const send = state === "asking" ? effects.filter((e) => e.kind !== "request-merge") : effects;
    // Effect keys are unique across items: a key that does not name its item would drop the same write on every other item.
    const unnamed = send.find((e) => e.key !== null && !e.key.includes(itemId(e.item)));
    if (unnamed) throw new Error(`effect key ${unnamed.key} does not name its item ${itemId(unnamed.item)}`);
    if (send.length) await d.enqueue(db, send, at);

    const final: ItemRow = { ...row2, state, wait, parked: state === "parked" ? row2.parked : null, mergeQueued: queued, redMain: facts.kind === "pr" ? facts.redMain : null, updatedAt: at };
    const rowWritten = !sameRow(final, stored);
    if (rowWritten) await writeRow(db, d, final, version);

    // 5. The history line (I9).
    const before = created ? null : original.state;
    const moved = before !== state || !sameWait(original.wait, wait);
    // A PR that stops waiting for its head's dependency manifests without them says so (src/deps/policy.ts).
    const gaveUp = facts.links?.depsGaveUp;
    if (moved && gaveUp && original.wait?.kind === "github" && original.wait.detail.what === "deps") {
      notes.push(`the dependency pins at ${gaveUp.head.slice(0, 7)} could not be read (${gaveUp.fails} tries): it goes on with the pins CI built`);
    }
    const changedAny = wrote || rowWritten || started || send.length > 0 || asked !== null;
    const refused = it.refused;
    const lineDue = moved || (event !== null && LINE_KINDS.includes(event.kind)) || (event !== null && key !== null && changedAny) || refused !== null;
    let line: string | null = null;
    if (lineDue) {
      const base = refused ?? it.line ?? (event ? eventLine(event, before, state) : recheckLine(lineKind, before, state, wait));
      const extra = [...notes, ...(asked ? [`asks: ${asked.text}`] : [])];
      line = extra.length ? `${base}; ${extra.join("; ")}` : base;
      const id = await d.insertEventLine(db, { item, at, kind: lineKind, actor: event ? actorOf(event) : null, via: viaOf(event), data: event ?? { kind: lineKind }, before, after: state, line }, refused ? null : key);
      if (id === null && key !== null && !refused) throw new Error(`core: event ${key} on ${itemId(item)} was applied by another step`);
    }
    if (before !== state) await d.emit(db, { kind: "item-moved", other: item, state, at, keys: [{ kind: "item", ref: itemId(item) }] });
    // What waits on the items it links to, and a cycle through it, follow its goal, its parking and its ignores: when one of
    // them changes, the items it links to (before and after) and the PRs of a cycle through it hear it.
    const ended = (x: State): boolean => x === "merged" || x === "closed";
    if (final.goal !== original.goal || !!final.parked !== !!original.parked || JSON.stringify(final.ignored) !== JSON.stringify(original.ignored) || (ended(state) && !ended(original.state))) {
      const ons = new Map<string, ItemKey>();
      for (const f of [facts0, facts]) {
        for (const l of f.links?.waitsOn ?? []) ons.set(itemId(l.item), l.item);
        for (const k of f.links?.cycle?.chain ?? []) if (itemId(k) !== itemId(item)) ons.set(itemId(k), k);
      }
      for (const x of final.ignored) ons.set(itemId(x.item), x.item);
      if (ons.size) await d.emit(db, ...[...ons.values()].map((on): ItemEvent => ({ item: on, at, key: `links:${itemId(item)}:${at}`, kind: "links-changed", from: item })));
    }
    return { item, before, after: state, next: n, changed: changedAny || line !== null, line };
  };
  if ((event === null || READ_FIRST.includes(event.kind)) && !db.inTransaction()) {
    // Any failure of the read-only run (a write seam, or a write a loader makes) leaves the answer to the locked run.
    const dry = await db.read(() => apply(dryDeps(d))).catch(() => null);
    if (dry) {
      noteStep(lineKind, "dry", dry.changed);
      await after();
      return dry;
    }
    missed.length = 0;
    later.clear();
  }
  const out = await db.write(async () => {
    db.afterCommit(after);
    return await apply(d);
  });
  noteStep(lineKind, appliedBefore ? "applied" : "locked", out.changed);
  return out;
}

/** A failed-alone event's own step takes the failing tests from the event: the history line that keeps them is written after next(). */
function withFailedAlone(f: Facts, event: ItemEvent | null): Facts {
  if (f.kind !== "pr" || event?.kind !== "merge-event" || event.event.kind !== "failed-alone" || f.merge.failedAlone?.batch !== event.event.batch) return f;
  return { ...f, merge: { ...f.merge, failedAlone: { ...f.merge.failedAlone, failing: event.event.failing } } };
}

/**
 * The row as written before next() runs: the event's intent with a state the table's checks accept (a goal on an idle row,
 * a hold on an open one, a resumed parked row). Only this transaction sees it; the step's final write sets the real state.
 */
function provisional(row: ItemRow): ItemRow {
  if (row.parked) return { ...row, state: "parked", wait: null, mergeQueued: null };
  const fits = row.state !== "parked" && !(row.state === "idle" && row.goal !== null) && (row.mergeQueued === null || row.state === "waiting" || row.state === "working");
  return fits ? row : { ...row, state: "working", wait: null };
}

async function writeRow(db: Db, d: ReduceDeps, row: ItemRow, version: number): Promise<void> {
  if (!(await d.writeItemRow(db, row, version))) throw new Error(`core: item_state ${itemId(row.item)} changed under the row lock (version ${version})`);
}
