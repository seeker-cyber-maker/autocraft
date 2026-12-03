// The reducer (design 2.6): an event applied twice changes nothing, and a re-check key re-runs exactly the items waiting on
// it, over an in-memory store passed through its seams. On the real tables: a goal set on an idle row is stored, the
// automatic rule takes up only what an opted-in runner can review, and two failures at one head ask once and stop.
import assert from "node:assert/strict";
import { test } from "node:test";
import { itemId } from "../src/item/contract.ts";
import type { Ask, Facts, ItemEvent, ItemKey, ItemRow, Next, Question, Recommendation, Wait } from "../src/item/contract.ts";
import type { RunEnd, SessionReport, Task, TaskRun, TaskSpec } from "../src/task/contract.ts";
import { doKind } from "../src/task/kinds/do.ts";
import type { Effect } from "../src/effects/contract.ts";
import type { Command } from "../src/commands/contract.ts";
import { applyIntent, reduce, reduceItem, recheckItem, type ReduceDeps } from "../src/item/reduce.ts";
import { applyCommands } from "../src/commands/apply.ts";
import { afterUpdateOf, ownEdges, reviewFacts } from "../src/item/facts.ts";
import { next } from "../src/item/next.ts";
import { loadItemRow, openQuestion, questionsOf, writeItemRow } from "../src/data/item/index.ts";
import { endRun, insertRun, insertTask, loadRun, moveTask, runsOf, stopsOfRuns, tasksOf, triesAt } from "../src/data/task/index.ts";
import { loadCoreHealth, releaseFaults } from "../src/runner/core-health.ts";
import { ask } from "../src/item/questions.ts";
import { testDatabase, testDb } from "./test-db.ts";

/** A database with the app schema, for tests that write real task rows. */
async function migratedDb() {
  const t = await testDatabase();
  return Object.assign(await t.open({ app: true }), { close: () => t.close() });
}
import { connectDb } from "./helpers/raw-db.ts";

const T0 = "2026-11-29T10:00:00.000Z";
const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString();
const REPO = "org/app";
const key = (n: number): ItemKey => ({ repo: REPO, number: n });
const runnerWait = (login: string): Wait => ({ kind: "runner", ref: `login:${login}`, since: T0, detail: { task: "fix" } });

function rowOf(n: number, patch: Partial<ItemRow> = {}): ItemRow {
  return {
    item: key(n), kind: "pr", state: "idle", goal: null, fullReview: false, started: null, approved: null, acceptedHead: null, seenHead: null, weight: 5,
    parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null, mergeRefused: null, triesSince: null, wait: null,
    parked: null, prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 0, updatedAt: T0, ...patch,
  };
}

/** An in-memory store behind the reducer's seams, with a next() the test sets. */
function world(rows: ItemRow[], decide: (f: Facts) => Next) {
  const s = {
    rows: new Map(rows.map((r) => [itemId(r.item), structuredClone(r)])),
    tasks: new Map<number, Task>(),
    runs: new Map<number, TaskRun>(),
    lines: [] as { item: string; key: string | null; line: string }[],
    effects: [] as Effect[],
    nextCalls: [] as string[],
    commandCalls: 0,
    decide,
    /** The PR head the mirror shows. */
    head: "h1",
  };
  let ids = 0;
  const liveOf = (item: ItemKey) => [...s.tasks.values()].filter((t) => itemId(t.item) === itemId(item) && (t.state === "queued" || t.state === "running"));
  const deps: Partial<ReduceDeps> = {
    lockItemRow: async (_db, item) => structuredClone(s.rows.get(itemId(item)) ?? null),
    ensureItemRow: async (_db, item, kind) => { const r = rowOf(item.number, { item, kind }); s.rows.set(itemId(item), r); return r; },
    writeItemRow: async (_db, row, version) => {
      const cur = s.rows.get(itemId(row.item));
      if (!cur || cur.version !== version) return false;
      s.rows.set(itemId(row.item), structuredClone({ ...row, version: version + 1 }));
      return true;
    },
    itemsWaitingOn: async (_db, keys) => [...s.rows.values()].filter((r) => r.state === "waiting" && keys.some((k) => k.kind === r.wait?.kind && k.ref === r.wait?.ref)).map((r) => r.item),
    waitsDue: async () => [],
    eventApplied: async (_db, item, k) => s.lines.some((l) => l.item === itemId(item) && l.key === k),
    insertEventLine: async (_db, line, k) => {
      if (k && s.lines.some((l) => l.item === itemId(line.item) && l.key === k)) return null;
      s.lines.push({ item: itemId(line.item), key: k, line: line.line });
      return s.lines.length;
    },
    insertTask: async (_db, spec: TaskSpec, createdAt) => {
      const t: Task = { ...spec, id: ++ids, state: "queued", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt, endedAt: null };
      s.tasks.set(t.id, t);
      return structuredClone(t);
    },
    loadTask: async (_db, id) => structuredClone(s.tasks.get(id) ?? null),
    loadRun: async (_db, id) => structuredClone(s.runs.get(id) ?? null),
    taskStops: async (_db, taskId, ex) => stopsOfRuns([...s.runs.values()].filter((r) => r.taskId === taskId), ex),
    moveTask: async (_db, id, from, patch) => {
      const t = s.tasks.get(id);
      if (!t || !from.includes(t.state)) return false;
      const { at: when, ...rest } = patch;
      Object.assign(t, rest, patch.state === "done" || patch.state === "cancelled" ? { endedAt: when } : {});
      return true;
    },
    insertRun: async (_db, run) => { const r: TaskRun = { ...run, id: ++ids, endedAt: null, end: null, gate: [], turns: 0, cost: 0, transcript: null }; s.runs.set(r.id, r); return r; },
    itemKindOf: async () => "pr",
    loadFacts: async (_db, item, now) => {
      const row = s.rows.get(itemId(item));
      if (!row) return null;
      const live = liveOf(item);
      const pushing = live.find((t) => t.pushes);
      const all = [...s.tasks.values()].filter((t) => itemId(t.item) === itemId(item));
      const afterUpdate = afterUpdateOf(row, all, ownEdges([], all), s.head, null);
      return {
        kind: "pr", item, row: structuredClone(row), now, question: null, ...(afterUpdate ? { afterUpdate } : {}),
        live: { pushing: pushing ? { task: pushing, claimed: pushing.state === "running" } : null, readOnly: live.filter((t) => !t.pushes).map((t) => ({ task: t, claimed: t.state === "running" })) },
        tries: {}, runner: {}, ownRunners: {}, pods: { workspace: true, build: true }, paused: {}, infra: {},
        github: { state: "open", draft: false, head: s.head, base: "main", defaultBranch: "main", defaultHead: null, author: "alice", authorActiveAt: null, fork: false, maintainerCanModify: true },
        landing: { to: "branch", why: null, resolution: null },
        redMain: null,
        review: reviewFacts(row, s.head, live, ownEdges([], live)),
        merge: { batch: null, place: null, mergeable: "mergeable", inFlight: null, refused: null, approverCanWrite: true, humanRule: null, ejected: null },
      } as unknown as Facts;
    },
    next: (f) => { s.nextCalls.push(itemId(f.item)); return s.decide(f); },
    applyCommands: (row, commands, by) => {
      s.commandCalls++;
      const merge = commands.some((c) => c.word === "merge");
      return { row: merge ? { ...row, goal: "merge", approved: by, started: by } : row, tasks: [], effects: [], cancel: [], queuedBehind: null, line: merge ? "approved for merge" : "nothing" };
    },
    retryRule: (tries, end) => end.end === "outcome" && tries.work + 1 >= 2 ? { type: "failed-twice", tries: tries.work + 1, why: "it failed" } : { type: "retry-now", try: tries.work + 2, note: "again" },
    ask: async (_db, item, a, when) => ({ id: 1, item, kind: a.kind, text: a.text, recommendation: a.recommendation, options: [], cause: a.cause, taskId: null, askedAt: when, inbox: [], state: "open" }) as Question,
    withdraw: async () => {},
    answer: async () => null,
    enqueue: async (_db, effects) => { s.effects.push(...effects); return effects.map(() => 0); },
    followUpEffects: async () => [],
    postMergeReviewDue: async () => false,
    onMainCi: async () => null,
    emit: async () => {},
    prefetchSensitive: async () => {},
    prefetchReads: async () => new Map(),
    trackedRepos: async () => [],
    endItemSessions: async () => 0,
  };
  return { s, deps };
}

/** The slice of next() these tests walk: no goal is idle; a claimed pushing task is working; else the fix waits on mira's runner. */
function decide(f: Facts): Next {
  if (!f.row.goal) return { type: "done", state: "idle", why: "no goal" };
  const p = f.live.pushing;
  if (p?.claimed) return { type: "done", state: "working", why: "fix runs" };
  const spec: TaskSpec = { item: f.item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: { parts: [1] }, requestedBy: null, headAtStart: "h1", ...(p ? { taskId: p.task.id } : {}) };
  return { type: "start-task", task: spec, hold: runnerWait("mira"), why: "a part is planned" };
}

test("an event applied twice changes nothing", async () => {
  const db = await testDb();
  try {
    const { s, deps } = world([rowOf(1)], decide);
    const command: ItemEvent = { item: key(1), at: at(1), key: "comment:c1", kind: "command", by: { login: "mira", at: at(1), via: "github" }, commands: [{ word: "merge", fullReview: false }], text: "merge" };

    const first = await reduceItem(db, command, deps);
    assert.equal(first.after, "waiting");
    assert.ok(first.changed);
    const afterFirst = structuredClone({ row: s.rows.get(itemId(key(1))), tasks: [...s.tasks.values()], lines: s.lines.length });

    const again = await reduceItem(db, { ...command, at: at(2) }, deps);
    assert.equal(again.changed, false);
    assert.deepEqual({ row: s.rows.get(itemId(key(1))), tasks: [...s.tasks.values()], lines: s.lines.length }, afterFirst);
    assert.equal(s.commandCalls, 1, "the command's intent was applied once");

    // A run's end counts one try however often it arrives.
    const task = [...s.tasks.values()][0]!;
    task.state = "running";
    s.runs.set(99, { id: 99, taskId: task.id, try: 1, runner: { login: "mira", helper: null }, callId: null, workspaceId: null, claimedAt: at(3), endedAt: at(4), end: { end: "outcome", outcome: "failed", why: "the gate refused" }, gate: [], turns: 1, cost: 0, transcript: null });
    const ended: ItemEvent = { item: key(1), at: at(4), kind: "run-ended", taskId: task.id, runId: 99 };
    await reduceItem(db, ended, deps);
    const tries = s.tasks.get(task.id)!.tries;
    assert.equal(s.tasks.get(task.id)!.state, "queued", "a first work failure starts the next try");
    const version = s.rows.get(itemId(key(1)))!.version;
    const second = await reduceItem(db, { ...ended, at: at(5) }, deps);
    assert.equal(second.changed, false);
    assert.equal(s.tasks.get(task.id)!.tries, tries);
    assert.equal(s.rows.get(itemId(key(1)))!.version, version);

    // A re-check with nothing new writes nothing, and does not take the write lock.
    const lines = s.lines.length;
    let locks = 0;
    const stop = db.observe((e) => { if (e.kind === "write-lock") locks++; });
    await reduce(db, { kind: "runner-changed", login: "mira", at: at(6), keys: [{ kind: "runner", ref: "login:mira" }] }, { deps });
    stop();
    assert.equal(locks, 0, "a re-check that changes nothing holds no write lock");
    assert.equal(s.lines.length, lines);
    assert.equal(s.rows.get(itemId(key(1)))!.version, version);
  } finally {
    await db.close();
  }
});

test("a re-check key re-runs exactly the items waiting on it", async () => {
  const db = await testDb();
  try {
    const waiting = (n: number, login: string) => rowOf(n, { state: "waiting", goal: "merge", wait: runnerWait(login) });
    const podWait: Wait = { kind: "pod", ref: `workspace:${REPO}`, since: at(5), detail: { pool: "workspace" } };
    const { s, deps } = world([waiting(1, "mira"), waiting(2, "mira"), waiting(3, "zoe"), rowOf(4)], (f) => ({ type: "wait", wait: podWait, effects: [], why: "a workspace pod" }));

    const out = await reduce(db, { kind: "runner-changed", login: "mira", at: at(5), keys: [{ kind: "runner", ref: "login:mira" }] }, { deps });

    assert.deepEqual([...new Set(s.nextCalls)].sort(), [itemId(key(1)), itemId(key(2))]);
    assert.deepEqual(out.map((r) => itemId(r.item)).sort(), [itemId(key(1)), itemId(key(2))]);
    for (const n of [1, 2]) assert.equal(s.rows.get(itemId(key(n)))!.wait?.kind, "pod", "a re-checked item takes its new wait");
    assert.equal(s.rows.get(itemId(key(3)))!.version, 0, "an item waiting on another key is untouched");
    assert.equal(s.rows.get(itemId(key(4)))!.version, 0);
    assert.equal(s.lines.filter((l) => l.item === itemId(key(1))).length, 1, "the changed wait writes one history line");
  } finally {
    await db.close();
  }
});

// ---- on the real tables -------------------------------------------------------------------------------------------------

/**
 * Facts read from the real item, task and question tables; GitHub, CI and resources are fixed: an open PR at h1 with green,
 * fresh CI, and a runner opted in for the repo when `optedIn`. The real next(), retry rule and questions run on them.
 */
function realDeps(o: { optedIn: boolean; runs: Map<number, TaskRun>; conflicting?: boolean }): Partial<ReduceDeps> {
  const route = { first: null, ready: o.optedIn, ...(o.optedIn ? {} : { why: "not-opted-in" as const }) };
  return {
    itemKindOf: async () => "pr",
    loadRun: async (_db, id) => structuredClone(o.runs.get(id) ?? null),
    taskStops: async (_db, taskId, ex) => stopsOfRuns([...o.runs.values()].filter((r) => r.taskId === taskId), ex),
    emit: async () => {},
    loadFacts: async (db, item, now) => {
      const row = await loadItemRow(db, item);
      if (!row) return null;
      const head = "h1";
      const tasks = await tasksOf(db, item);
      const live = tasks.filter((t) => t.state === "queued" || t.state === "running");
      const pushing = live.find((t) => t.pushes);
      const released = (await loadCoreHealth(db)).releasedAt;
      return {
        kind: "pr", item, row, now, question: await openQuestion(db, item), ...(released !== undefined && { released }),
        live: { pushing: pushing ? { task: pushing, claimed: pushing.state === "running" } : null, readOnly: live.filter((t) => !t.pushes).map((t) => ({ task: t, claimed: t.state === "running" })) },
        tries: await triesAt(db, item, head, row.triesSince, released ?? null),
        runner: { review: route, fix: route, "ci-fix": route, conflict: route, implement: route, do: route }, ownRunners: {}, repins: {},
        pods: { workspace: true, build: true }, paused: {}, infra: {},
        github: { state: "open", draft: false, head, base: "main", defaultBranch: "main", defaultHead: null, author: "alice", authorActiveAt: null, fork: false, maintainerCanModify: true },
        landing: { to: "branch", why: null, resolution: null },
        redMain: null,
        ci: { head, state: "green", total: 1, running: 0, failing: [], failingChecks: [], failingRunIds: [], transient: false, rerunsAtHead: 0, noNewFailures: true, forkRunsAwaiting: false, forkApprovalRefused: null, touchesWorkflows: false },
        review: reviewFacts(row, head, tasks, ownEdges([], tasks)),
        merge: { batch: null, place: null, mergeable: o.conflicting ? "conflicting" : "mergeable", inFlight: null, refused: null, approverCanWrite: true, humanRule: null, ejected: null },
      } satisfies Facts;
    },
  };
}

test("a goal set on an idle row is stored, and the automatic rule needs an opted-in runner", async () => {
  const db = await connectDb(":memory:");
  try {
    const runs = new Map<number, TaskRun>();
    const merge: ItemEvent = { item: key(1), at: at(1), key: "comment:m1", kind: "command", by: { login: "mira", at: at(1), via: "github" }, commands: [{ word: "merge", fullReview: false }], text: "merge" };
    const r = await reduceItem(db, merge, realDeps({ optedIn: true, runs }));
    assert.notEqual(r.after, "idle");
    assert.equal((await loadItemRow(db, key(1)))?.goal, "merge");

    const auto = (n: number): ItemEvent => ({ item: key(n), at: at(2), key: "auto:1", kind: "auto-eligible" });
    const none = await reduceItem(db, auto(2), realDeps({ optedIn: false, runs }));
    assert.equal(none.after, "idle", "with no opted-in runner the item stays idle");
    assert.equal((await loadItemRow(db, key(2)))?.goal, null);
    assert.deepEqual(await tasksOf(db, key(2)), []);

    const taken = await reduceItem(db, auto(3), realDeps({ optedIn: true, runs }));
    assert.notEqual(taken.after, "idle");
    const row = await loadItemRow(db, key(3));
    assert.equal(row?.goal, "merge");
    assert.equal(row?.acceptedHead, "h1", "the rule accepts the head it judged");
    assert.deepEqual((await tasksOf(db, key(3))).map((t) => `${t.kind}:${t.scope}`), ["review:final"], "the head gets the final review, not a delta review");

    // Automatic work weighs less than a person's start; a person's command without a weight lifts it, a weight they gave stays.
    assert.ok(row!.weight < (await loadItemRow(db, key(1)))!.weight, "the rule's start ranks below a person's");
    const o = { question: null, head: "h1", live: { pushing: null, readOnly: [] } };
    const person = { login: "mira", at: at(3), via: "github" as const };
    assert.equal(applyCommands(row!, [{ word: "merge", fullReview: false }], person, o).row.weight, 5, "a person's merge lifts it to the person default");
    const low = applyCommands(row!, [{ word: "weight", weight: 2 }], person, o).row;
    assert.equal(applyCommands(low, [{ word: "merge", fullReview: false }], person, o).row.weight, 2, "a weight a person gave is kept");
    assert.ok(!applyCommands(row!, [{ word: "merge", fullReview: false }], person, o).row.weightGiven, "the person default a command without a weight leaves is not a given weight");

    // The person default a command without a weight word leaves is still lowered when the rule starts the item again.
    const plain: ItemEvent = { item: key(3), at: at(3), key: "comment:p3", kind: "command", by: person, commands: [{ word: "merge", fullReview: false }], text: "merge" };
    await reduceItem(db, plain, realDeps({ optedIn: true, runs }));
    const lifted = await loadItemRow(db, key(3));
    assert.equal(lifted?.weight, 5, "the person's command lifted the automatic weight to the person default");
    assert.equal(lifted?.weightGiven, false);
    await reduceItem(db, { item: key(3), at: at(3), key: "reopen:3", kind: "reopened" }, realDeps({ optedIn: true, runs }));
    assert.equal((await loadItemRow(db, key(3)))?.goal, null, "the item is idle again");
    await reduceItem(db, { item: key(3), at: at(4), key: "auto:2", kind: "auto-eligible" }, realDeps({ optedIn: true, runs }));
    const again = await loadItemRow(db, key(3));
    assert.equal(again?.goal, "merge", "the rule started the item again");
    assert.ok(again!.weight < 5, "a default weight no person gave is lowered again");
    assert.equal(again?.weightAuto, true);

    // A weight a person gave that equals the person default is kept when the rule starts the item, too.
    const personDefault = (await loadItemRow(db, key(1)))!.weight;
    const given: ItemEvent = { item: key(4), at: at(1), key: "comment:w4", kind: "command", by: { login: "mira", at: at(1), via: "github" }, commands: [{ word: "weight", weight: personDefault }], text: `weight ${personDefault}` };
    await reduceItem(db, given, realDeps({ optedIn: true, runs }));
    assert.notEqual((await reduceItem(db, auto(4), realDeps({ optedIn: true, runs }))).after, "idle");
    const kept = await loadItemRow(db, key(4));
    assert.equal(kept?.goal, "merge", "the rule started the item");
    assert.equal(kept?.weight, personDefault, "the weight the person gave stays");
    assert.ok(kept!.weight > row!.weight, "it ranks above the rule's own start");
    assert.equal(kept?.weightAuto, false);
  } finally {
    await db.close();
  }
});

test("a person's push request that fails twice asks, even when the review's recommendation is due next", async () => {
  const db = await connectDb(":memory:");
  try {
    const runs = new Map<number, TaskRun>();
    const deps = realDeps({ optedIn: true, runs });
    const by = { login: "mira", at: T0, via: "github" as const };
    await reduceItem(db, { item: key(1), at: T0, key: "comment:r1", kind: "command", by, commands: [{ word: "review" }], text: "review" }, deps);
    const review = (await tasksOf(db, key(1))).find((t) => t.kind === "review")!;
    const request = await insertTask(db, { item: key(1), kind: "do", scope: "push", pushes: true, instruction: "rename the flag", trigger: {}, requestedBy: by, headAtStart: "h1" }, at(1));
    await moveTask(db, review.id, ["queued", "running"], { state: "done", at: at(1), outcome: "replied", result: { summary: "fine", recommendation: { text: "Merge it.", commands: [{ word: "merge", fullReview: false }] } } });
    const fail = async (runId: number, min: number) => {
      runs.set(runId, { id: runId, taskId: request.id, try: 1, runner: { login: "mira", helper: null }, callId: null, workspaceId: null, claimedAt: at(min), endedAt: at(min), end: { end: "outcome", outcome: "failed", why: "the gate refused" }, gate: [], turns: 1, cost: 0, transcript: null });
      return await reduceItem(db, { item: key(1), at: at(min), kind: "run-ended", taskId: request.id, runId }, deps);
    };
    await fail(911, 2);
    assert.equal((await fail(912, 3)).after, "asking");
    assert.equal((await openQuestion(db, key(1)))?.kind, "failed-twice", "the request's failure is asked, not dropped for the recommendation");
  } finally {
    await db.close();
  }
});

test("two failed tries at one head ask once, and nothing more starts", async () => {
  const db = await connectDb(":memory:");
  try {
    const runs = new Map<number, TaskRun>();
    const deps = realDeps({ optedIn: true, runs });
    const by = { login: "mira", at: T0, via: "github" as const };
    // Approved for merge at h1, a final review covers it, and part 1 is planned: next() starts a fix.
    await reduceItem(db, { item: key(1), at: T0, key: "comment:m1", kind: "command", by, commands: [{ word: "merge", fullReview: false }], text: "merge" }, deps);
    const review = await insertTask(db, { item: key(1), kind: "review", scope: "final", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: "h1" }, at(1));
    for (const t of await tasksOf(db, key(1))) if (t.id !== review.id) await moveTask(db, t.id, ["queued", "running"], { state: "cancelled", at: at(1) });
    await moveTask(db, review.id, ["queued"], { state: "done", at: at(1), outcome: "replied", result: { summary: "fine" } });
    const row = (await loadItemRow(db, key(1)))!;
    const part = { n: 1, title: "Handle the empty list", source: "review" as const, blocking: true, state: "planned" as const };
    await writeItemRow(db, { ...row, parts: [part], updatedAt: at(1) }, row.version);
    await recheckItem(db, key(1), at(2), "recheck", { deps });
    const fix = (await tasksOf(db, key(1))).find((t) => t.kind === "fix");
    assert.ok(fix, "a fix starts for the planned part");

    const fail = async (runId: number, min: number) => {
      runs.set(runId, { id: runId, taskId: fix.id, try: 1, runner: { login: "mira", helper: null }, callId: null, workspaceId: null, claimedAt: at(min), endedAt: at(min), end: { end: "outcome", outcome: "failed", why: "the gate refused" }, gate: [], turns: 1, cost: 0, transcript: null });
      return await reduceItem(db, { item: key(1), at: at(min), kind: "run-ended", taskId: fix.id, runId }, deps);
    };
    assert.notEqual((await fail(901, 3)).after, "asking", "the first failure tries again");
    assert.equal((await fail(902, 4)).after, "asking");
    const q = await openQuestion(db, key(1));
    assert.equal(q?.kind, "failed-twice");

    for (const min of [5, 6]) assert.equal((await recheckItem(db, key(1), at(min), "sweep", { deps })).after, "asking");
    assert.equal((await tasksOf(db, key(1))).filter((t) => t.kind === "fix").length, 1, "no new fix task starts");
    assert.equal((await questionsOf(db, key(1))).length, 1, "the question is not withdrawn and asked again");

    // An ask is a question about the item, not an answer: it runs beside the open question, which stays open with its tries.
    const window = (await loadItemRow(db, key(1)))?.triesSince;
    const asked = await reduceItem(db, { item: key(1), at: at(7), key: "comment:m2", kind: "command", by: { ...by, at: at(7) }, commands: [{ word: "do", form: "read-only", instructions: "why does the fix keep failing?" }], text: "ask why does the fix keep failing?" }, deps);
    assert.equal(asked.after, "asking");
    assert.equal((await loadItemRow(db, key(1)))?.triesSince, window, "the ask keeps the tries window");
    assert.equal((await openQuestion(db, key(1)))?.id, q.id, "the failed-twice question stays open");
    assert.equal((await questionsOf(db, key(1))).length, 1);
    const tasks = await tasksOf(db, key(1));
    assert.ok(tasks.some((t) => t.kind === "do" && t.scope === "read-only" && t.state === "queued"), "the ask runs");
    assert.equal(tasks.filter((t) => t.kind === "fix").length, 1, "the failed fix does not start again");
  } finally {
    await db.close();
  }
});

test("a weight keeps the tries window, and a task queued before a reset still reaches failed-twice", async () => {
  const db = await connectDb(":memory:");
  try {
    const deps = { ...realDeps({ optedIn: true, runs: new Map() }), loadRun };
    const by = (min: number) => ({ login: "mira", at: at(min), via: "github" as const });
    const command = (min: number, commands: Command[], text: string) =>
      reduceItem(db, { item: key(1), at: at(min), key: `comment:c${min}`, kind: "command", by: by(min), commands, text }, deps);
    const ask = { word: "do" as const, form: "read-only" as const };
    await command(0, [{ ...ask, instructions: "list two ways to change the greeting and ask me which one" }], "ask");
    const first = (await tasksOf(db, key(1))).find((t) => t.kind === "do");
    assert.ok(first, "the do task is queued");
    const fail = async (taskId: number, min: number) => {
      await moveTask(db, taskId, ["queued"], { state: "running", at: at(min) });
      const run = await insertRun(db, { taskId, try: 1, runner: { login: "mira", helper: null }, callId: null, workspaceId: null, claimedAt: at(min) });
      await endRun(db, run.id, { end: "outcome", outcome: "failed", why: "no readable question" }, { at: at(min) });
      return await reduceItem(db, { item: key(1), at: at(min), kind: "run-ended", taskId, runId: run.id }, deps);
    };
    assert.notEqual((await fail(first.id, 1)).after, "asking", "the first failure tries again");

    const window = (await loadItemRow(db, key(1)))?.triesSince;
    await command(2, [{ word: "weight", weight: 6 }], "weight 6");
    assert.equal((await loadItemRow(db, key(1)))?.triesSince, window, "a weight does not reset the tries window");
    await command(3, [{ word: "do", form: "push", instructions: "use the shorter one" }], "do use the shorter one");
    assert.notEqual((await loadItemRow(db, key(1)))?.triesSince, window, "a new do that changes the work resets it");
    const second = (await tasksOf(db, key(1))).find((t) => t.kind === "do" && t.id !== first.id)!;
    assert.equal((await triesAt(db, key(1), "h1", at(3)))[`do:${second.id}`]?.work ?? 0, 0, "the new do starts with no tries");

    // The first do was queued before the reset: its second failure still asks.
    assert.equal((await fail(first.id, 4)).after, "asking");
    const q = await openQuestion(db, key(1));
    assert.equal(q?.kind, "failed-twice");
    assert.equal((await recheckItem(db, key(1), at(5), "sweep", { deps })).after, "asking", "the question's cause still holds after the task ended");
  } finally {
    await db.close();
  }
});

test("new code tries again what failed for AutoCraft's own fault and what waits on an infra layer; the work's failures keep asking", async () => {
  const db = await connectDb(":memory:");
  try {
    const deps = { ...realDeps({ optedIn: true, runs: new Map(), conflicting: true }), loadRun };
    // Approved for merge at h1 with a final review covering it, while the branch conflicts with the default branch.
    const approve = async (n: number) => {
      await reduceItem(db, { item: key(n), at: T0, key: `comment:m${n}`, kind: "command", by: { login: "mira", at: T0, via: "github" }, commands: [{ word: "merge", fullReview: false }], text: "merge" }, deps);
      const review = await insertTask(db, { item: key(n), kind: "review", scope: "final", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: "h1" }, at(0));
      for (const t of await tasksOf(db, key(n))) if (t.id !== review.id) await moveTask(db, t.id, ["queued", "running"], { state: "cancelled", at: at(0) });
      await moveTask(db, review.id, ["queued"], { state: "done", at: at(0), outcome: "replied", result: { summary: "fine" } });
      return await recheckItem(db, key(n), at(0), "recheck", { deps });
    };
    // Ends the item's live task's run (claiming it first when queued) as a failed try, or as an infra failure on `layer`.
    const fail = async (n: number, min: number, own: boolean, layer?: "lint") => {
      const task = (await tasksOf(db, key(n))).find((t) => t.state === "queued" || t.state === "running")!;
      if (task.state === "queued") {
        await moveTask(db, task.id, ["queued"], { state: "running", at: at(min) });
        await insertRun(db, { taskId: task.id, try: task.tries + 1, runner: { login: "mira", helper: null }, callId: null, workspaceId: null, claimedAt: at(min) });
      }
      const run = (await runsOf(db, task.id)).at(-1)!;
      if (layer) {
        await endRun(db, run.id, { end: "infra", layer, error: "owner unknown" }, { at: at(min) });
        return await reduceItem(db, { item: key(n), at: at(min), kind: "run-lost", taskId: task.id, runId: run.id, layer, error: "owner unknown" }, deps);
      }
      await endRun(db, run.id, { end: "outcome", outcome: "failed", why: "the gate refused the merge", ...(own && { own: true as const }) }, { at: at(min) });
      return await reduceItem(db, { item: key(n), at: at(min), kind: "run-ended", taskId: task.id, runId: run.id }, deps);
    };
    // Item 1 fails for AutoCraft's own fault, item 2 in its work, item 4 first for its own fault and last in its work.
    for (const [n, owns] of [[1, [true, true, true]], [2, [false, false, false]], [4, [true, true, false]]] as const) {
      assert.equal((await approve(n)).after, "working", "the harness merges the default branch");
      assert.notEqual((await fail(n, 1, owns[0])).after, "asking", "a failed update goes on to the conflict fix");
      assert.notEqual((await fail(n, 2, owns[1])).after, "asking", "the first failure tries again");
      assert.equal((await fail(n, 3, owns[2])).after, "asking");
      assert.equal((await openQuestion(db, key(n)))?.kind, "failed-twice");
    }
    assert.match((await openQuestion(db, key(1)))!.text, /AutoCraft's own/);
    assert.doesNotMatch((await openQuestion(db, key(2)))!.text, /AutoCraft's own/);
    assert.equal((await recheckItem(db, key(1), at(4), "sweep", { deps })).after, "asking", "the same code does not try again");
    // A third item's step fails on an infra layer past its retries: it waits on that layer.
    await approve(3);
    for (const min of [1, 2, 3, 4]) await fail(3, min / 2, false, "lint");
    assert.equal((await loadItemRow(db, key(3)))?.wait?.kind, "infra");

    // New code releases the own faults: the item whose tries failed for AutoCraft's own fault tries again, the other still asks.
    assert.ok(await releaseFaults(db, "v2", at(5)));
    await reduce(db, { kind: "health-changed", layer: "harness", healthy: true, at: at(5), keys: [{ kind: "infra", ref: "harness" }] }, { deps });
    assert.notEqual((await loadItemRow(db, key(1)))?.state, "asking");
    assert.equal(await openQuestion(db, key(1)), null, "the question is withdrawn");
    assert.ok((await tasksOf(db, key(1))).some((t) => t.state === "queued" || t.state === "running"), "the step runs again");
    assert.equal((await loadItemRow(db, key(2)))?.state, "asking");
    assert.equal((await openQuestion(db, key(2)))?.kind, "failed-twice");
    assert.notEqual((await loadItemRow(db, key(3)))?.wait?.kind, "infra", "the infra wait ends at once under new code");
    assert.equal((await openQuestion(db, key(4)))?.kind, "failed-twice", "a question whose last failure was the work's stays");
    // A version releases once: its second start, or a return to it after a newer one, releases nothing.
    assert.equal(await releaseFaults(db, "v2", at(6)), false);
    assert.ok(await releaseFaults(db, "v3", at(7)));
    assert.equal(await releaseFaults(db, "v2", at(8)), false);
  } finally {
    await db.close();
  }
});

test("a review stopped on a question that the change is too large to review runs once new code is deployed", async () => {
  const db = await connectDb(":memory:");
  try {
    const runs = new Map<number, TaskRun>();
    const deps = { ...realDeps({ optedIn: true, runs }), loadRun };
    const by = { login: "mira", at: T0, via: "github" as const };
    await reduceItem(db, { item: key(1), at: T0, key: "comment:m1", kind: "command", by, commands: [{ word: "merge", fullReview: true }], text: "review and merge" }, deps);
    const review = (await tasksOf(db, key(1))).find((t) => t.kind === "review" && t.scope === "full")!;
    assert.ok(review, "the full review is queued");
    // What code before every change was reviewed stored for a large diff: the review failed and a cannot question is open.
    const detail = "org/app#1 is too large to review automatically";
    await moveTask(db, review.id, ["queued"], { state: "done", at: at(1), outcome: "failed", result: { summary: detail } });
    const cause = { kind: "cannot", head: "h1", rule: "too-large", detail, taskId: review.id } as unknown as Extract<Question["cause"], { kind: "cannot" }>;
    await ask(db, key(1), { kind: "cannot", text: detail, recommendation: [], cause }, at(1));
    const row = (await loadItemRow(db, key(1)))!;
    await writeItemRow(db, { ...row, state: "asking", wait: null, updatedAt: at(1) }, row.version);
    assert.equal((await openQuestion(db, key(1)))?.kind, "cannot");

    assert.ok(await releaseFaults(db, "v2", at(2)));
    await reduce(db, { kind: "health-changed", layer: "harness", healthy: true, at: at(2), keys: [{ kind: "infra", ref: "harness" }] }, { deps });
    assert.equal(await openQuestion(db, key(1)), null, "the question is withdrawn");
    assert.ok((await tasksOf(db, key(1))).some((t) => t.id !== review.id && t.kind === "review" && t.scope === "full" && t.state === "queued"), "the review is planned again");
  } finally {
    await db.close();
  }
});

test("a do decision asked in plain text is a question, and structured options are kept", () => {
  const task = { id: 9, item: key(1), kind: "do", scope: "push", pushes: true, instruction: "ask me which wording", trigger: {}, requestedBy: null, headAtStart: "h1",
    state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt: T0, endedAt: null } satisfies Task;
  const text = "Which wording do you want? Option A: hello, world. Option B: hi, world. Reply with A or B.";
  const plain = doKind.end(task, { outcome: "needs-decision", summary: "two wordings", question: text as unknown as SessionReport["question"] });
  assert.ok(plain.end === "outcome" && plain.outcome === "needs-decision", "a plain-text question asks, it does not fail the try");
  assert.equal(plain.result?.question?.text, text);
  const options = [{ label: "A", commands: [{ word: "do", form: "push", instructions: "use hello, world" }] }];
  const structured = doKind.end(task, { outcome: "needs-decision", summary: "two wordings", question: { text, options } as unknown as SessionReport["question"] });
  assert.ok(structured.end === "outcome" && structured.outcome === "needs-decision");
  assert.deepEqual(structured.result?.question?.options.map((o) => o.label), ["A"]);

  // Every option question carries its recommended option as the yes: the marked one, else the first; an option whose commands
  // do not read is the label as the do's instruction.
  const unread = [{ label: "Rework on the old head", commands: ["rework it"] }, { label: "Recommended: merge main first", commands: ["merge main first"] }];
  const marked = doKind.end(task, { outcome: "needs-decision", summary: "merge first?", question: { text, options: unread } as unknown as SessionReport["question"] });
  assert.ok(marked.end === "outcome" && marked.outcome === "needs-decision");
  assert.deepEqual(marked.result?.question?.recommendation, [{ word: "do", instructions: "merge main first", form: "push" }]);
  assert.deepEqual(marked.result?.question?.options.map((o) => o.label), ["Rework on the old head", "merge main first"]);
  const update = [{ label: "Update first", commands: ["update: rework it"] }, { label: "Old head", commands: [{ word: "do", form: "push", instructions: "rework it" }] }];
  const first = doKind.end(task, { outcome: "needs-decision", summary: "merge first?", question: { text, options: update } as unknown as SessionReport["question"] });
  assert.ok(first.end === "outcome" && first.outcome === "needs-decision");
  assert.deepEqual(first.result?.question?.recommendation, [{ word: "update" }, { word: "do", instructions: "rework it", form: "push" }]);
});

test("work asked after an update starts only on a head that holds its merge, and is dropped with a reply when it will not", async () => {
  const db = await migratedDb();
  try {
    const by = { login: "mira", at: at(1), via: "github" as const };
    const fresh = (n: number) => {
      const applied = applyCommands(rowOf(n), [{ word: "update" }, { word: "do", instructions: "rework it", form: "push" }], by, { question: null, head: "h1", live: { pushing: null, readOnly: [] } });
      assert.deepEqual(applied.tasks.map((t) => t.kind), ["conflict"], "the merge starts at once");
      assert.deepEqual(applied.row.requests.map((t) => [t.kind, t.trigger.afterUpdate]), [["do", applied.tasks[0]!.trigger.update]], "the work waits for that update");
      return applied;
    };
    const endWith = async (s: ReturnType<typeof world>["s"], deps: Partial<ReduceDeps>, n: number, taskId: number, runId: number, end: RunEnd) => {
      s.runs.set(runId, { id: runId, taskId, try: 1, runner: { login: "mira", helper: null }, callId: null, workspaceId: null, claimedAt: at(2), endedAt: at(3), end, gate: [], turns: 0, cost: 0, transcript: null });
      await reduceItem(db, { item: key(n), at: at(3), kind: "run-ended", taskId, runId }, deps);
    };
    const doTasks = (s: ReturnType<typeof world>["s"]) => [...s.tasks.values()].filter((t) => t.kind === "do");

    // A branch that cannot take the merge from AutoCraft: the work is dropped, and the reply says why.
    {
      const applied = fresh(1);
      const { s, deps } = world([applied.row], next);
      const merge = await deps.insertTask!(db, applied.tasks[0]!, at(1));
      s.tasks.get(merge.id)!.state = "running";
      const landing = { why: "fork-workflows" as const, detail: "merging main brings in CI workflow changes (.github/workflows/ci.yml), which GitHub lets no app push to a fork" };
      await endWith(s, deps, 1, merge.id, 50, { end: "outcome", outcome: "nothing-to-do", result: { summary: "Nothing was pushed", landing } });
      assert.deepEqual(s.rows.get(itemId(key(1)))!.requests, [], "the work asked after the update is dropped");
      assert.equal(doTasks(s).length, 0, "it never runs on the unmerged head");
      const reply = s.effects.find((e) => e.kind === "comment");
      assert.ok(reply && "body" in reply && /did not run/.test(reply.body) && /workflow/.test(reply.body), "the reply says what did not run and why");
    }

    // A merge that fails for good drops its own work with a reply; another message's work queued behind it stays.
    {
      const applied = fresh(2);
      const other = { ...applied.row.requests[0]!, instruction: "rename the flag", trigger: { replyTo: { via: "github" as const } }, requestedBy: { login: "ola", at: at(2), via: "github" as const } };
      const { s, deps } = world([{ ...applied.row, requests: [...applied.row.requests, other] }], next);
      deps.retryRule = () => ({ type: "failed-twice", tries: 2, why: "it failed twice" });
      const merge = await deps.insertTask!(db, applied.tasks[0]!, at(1));
      s.tasks.get(merge.id)!.state = "running";
      await endWith(s, deps, 2, merge.id, 60, { end: "outcome", outcome: "failed", why: "the gate refused the merge at lint", result: { summary: "the gate refused the merge at lint" } });
      assert.equal(doTasks(s).length, 0, "nothing runs on the unmerged head");
      assert.deepEqual(s.rows.get(itemId(key(2)))!.requests.map((r) => r.instruction), ["rename the flag"], "only the update's own work is dropped");
      const reply = s.effects.find((e) => e.kind === "comment" && e.key?.startsWith("after-update-dropped"));
      assert.ok(reply && "body" in reply && /dropped/.test(reply.body) && /lint/.test(reply.body), "the reply says it was dropped and why");
    }

    // A pushed merge: the work waits while the mirror shows the old head, and starts on the head that holds the merge.
    {
      const applied = fresh(3);
      const { s, deps } = world([applied.row], next);
      const merge = await deps.insertTask!(db, applied.tasks[0]!, at(1));
      s.tasks.get(merge.id)!.state = "running";
      await endWith(s, deps, 3, merge.id, 70, { end: "outcome", outcome: "pushed", pushedHead: "h2", result: { summary: "Merge main", mergedDefault: "m1" } });
      assert.equal(doTasks(s).length, 0, "nothing starts on the head the mirror still shows");
      assert.equal(s.rows.get(itemId(key(3)))!.requests.length, 1, "the work still waits");
      s.head = "h2";
      await reduceItem(db, { item: key(3), at: at(4), kind: "head-moved", head: "h2", own: true, pusher: null }, deps);
      assert.deepEqual(doTasks(s).map((t) => t.headAtStart), ["h2"], "the work starts on the merged head");
    }

    // Goal work set after the update (a fix-up) holds, with the reason, when the merge does not reach the branch; a person's next
    // command lifts the hold.
    {
      const applied = applyCommands(rowOf(4), [{ word: "update" }, { word: "fix", parts: null }], by, { question: null, head: "h1", live: { pushing: null, readOnly: [] } });
      assert.equal(applied.row.updateFirst?.key, applied.tasks[0]!.trigger.update, "the fix-up waits for that update");
      const { s, deps } = world([applied.row], next);
      deps.applyCommands = applyCommands;
      const merge = await deps.insertTask!(db, applied.tasks[0]!, at(1));
      s.tasks.get(merge.id)!.state = "running";
      const landing = { why: "push-denied" as const, detail: "the fork allows no edits by maintainers" };
      await endWith(s, deps, 4, merge.id, 80, { end: "outcome", outcome: "nothing-to-do", result: { summary: "Nothing was pushed", landing } });
      const row = s.rows.get(itemId(key(4)))!;
      assert.equal(row.state, "parked", "the fix-up holds instead of running on the unmerged head");
      assert.match(row.updateFirst?.why ?? "", /no edits by maintainers/, "the hold names why");
      assert.equal([...s.tasks.values()].filter((t) => t.kind !== "conflict").length, 0, "nothing else runs");
      assert.ok(s.effects.some((e) => e.kind === "comment" && "body" in e && /on hold/.test(e.body)), "the reply says the work is held");
      await reduceItem(db, { item: key(4), at: at(5), key: "comment:w4", kind: "command", by: { ...by, at: at(5) }, commands: [{ word: "weight", weight: 8 }], text: "high" }, deps);
      const after = s.rows.get(itemId(key(4)))!;
      assert.ok(after.parked === null && !after.updateFirst, "a new command lifts the hold");
    }
  } finally {
    await db.close();
  }
});

test("an approved PR does not merge without the work a person asked for: it asks, and a merge or the work sent again ends the hold", async () => {
  const db = await migratedDb();
  try {
    const by = { login: "mira", at: at(1), via: "github" as const };
    const applied = applyCommands(rowOf(1), [{ word: "merge", fullReview: false }, { word: "update" }, { word: "do", instructions: "rework the parser", form: "push" }], by, { question: null, head: "h1", live: { pushing: null, readOnly: [] } });
    const { s, deps } = world([applied.row], next);
    deps.applyCommands = applyCommands;
    const asked: Ask[] = [];
    const ask0 = deps.ask!;
    deps.ask = async (d, item, a, when) => { asked.push(a); return ask0(d, item, a, when); };
    const merge = await deps.insertTask!(db, applied.tasks[0]!, at(1));
    s.tasks.get(merge.id)!.state = "running";
    s.runs.set(50, { id: 50, taskId: merge.id, try: 1, runner: { login: "mira", helper: null }, callId: null, workspaceId: null, claimedAt: at(2), endedAt: at(3), gate: [], turns: 0, cost: 0, transcript: null,
      end: { end: "outcome", outcome: "nothing-to-do", result: { summary: "Nothing was pushed", landing: { why: "push-denied", detail: "the fork allows no edits by maintainers" } } } });
    await reduceItem(db, { item: key(1), at: at(3), kind: "run-ended", taskId: merge.id, runId: 50 }, deps);

    const held = s.rows.get(itemId(key(1)))!;
    assert.equal(held.state, "asking", "the merge waits for a person");
    assert.ok(asked.length === 1 && /mira asked for did not run/.test(asked[0]!.text) && /rework the parser/.test(asked[0]!.text) && /no edits by maintainers/.test(asked[0]!.text), "the question names the work and why it did not run");
    assert.deepEqual(asked[0]!.inbox, ["mira"], "it goes to the person who asked");

    // A yes sends the work again as it was asked: after an update, and the hold ends.
    const question = { id: 1, item: key(1), kind: asked[0]!.kind, text: asked[0]!.text, recommendation: asked[0]!.recommendation, options: [], cause: asked[0]!.cause, taskId: null, askedAt: at(3), inbox: ["mira"], state: "open" } as Question;
    const again = applyCommands(held, [{ word: "yes" }], { ...by, at: at(4) }, { question, head: "h1", live: { pushing: null, readOnly: [] } });
    assert.deepEqual(again.tasks.map((t) => t.kind), ["conflict"], "the update runs again first");
    assert.ok(again.row.requests.some((r) => r.kind === "do" && r.trigger.afterUpdate === again.tasks[0]!.trigger.update), "the work waits for it");
    assert.ok(!again.row.droppedWork, "the hold ends");

    // A person's merge merges without it: the merge path goes on.
    await reduceItem(db, { item: key(1), at: at(5), key: "comment:m1", kind: "command", by: { ...by, at: at(5) }, commands: [{ word: "merge", fullReview: false }], text: "merge" }, deps);
    const after = s.rows.get(itemId(key(1)))!;
    assert.ok(!after.droppedWork && after.state !== "asking", "the merge no longer waits for the work");
    assert.equal(asked.length, 1, "nothing more is asked");
  } finally {
    await db.close();
  }
});

test("work asked after an update waits on the question the update's conflict asked, and runs once the answer's merge lands", () => {
  const by = { login: "mira", at: at(1), via: "github" as const };
  const applied = applyCommands(rowOf(5), [{ word: "update" }, { word: "do", instructions: "rework it", form: "push" }], by, { question: null, head: "h1", live: { pushing: null, readOnly: [] } });
  const k = applied.tasks[0]!.trigger.update!;
  const row = { ...applied.row, state: "asking" as const };
  const taskOf = (id: number, spec: TaskSpec, end: Partial<Task>): Task => ({
    ...spec, id, state: "done", outcome: null, result: null, pushedHead: null, tries: 1, infraFailures: 0, notBefore: null, sessionId: null, createdAt: at(2), endedAt: at(3), ...end,
  });
  const asker = taskOf(10, applied.tasks[0]!, { outcome: "needs-decision", result: { summary: "main renamed the file this PR changes" } });
  const question: Question = { id: 3, item: key(5), kind: "decision", text: "Keep the rename?", recommendation: [], options: [], cause: { kind: "decision", head: "h1", taskId: 10 }, taskId: 10, askedAt: at(3), inbox: ["mira"], state: "open" };
  assert.equal(afterUpdateOf(row, [asker], [], "h1", null, 10)?.[k]?.state, "running", "an open question of the update holds its work, not drops it");
  assert.equal(afterUpdateOf(row, [asker], [], "h1", null, null)?.[k]?.state, "dropped", "once nobody answers with a merge, the work is dropped");

  const answered = applyCommands(row, [{ word: "answer", instructions: "keep main's rename and apply the change there" }], by, { question, head: "h1", live: { pushing: null, readOnly: [] }, asker });
  const again = [...answered.tasks, ...answered.row.requests].find((t) => t.kind === "conflict")!;
  assert.equal(again.trigger.update, k, "the answer runs the same update again");
  assert.equal(afterUpdateOf(answered.row, [asker], [], "h1", null, null)?.[k]?.state, "running", "queued behind other work, it is running");
  const merged = taskOf(11, again, { outcome: "pushed", headAtStart: "h1", pushedHead: "h2", result: { summary: "merged main", mergedDefault: "m1" } });
  const tasks = [asker, merged];
  const started = { ...answered.row, requests: answered.row.requests.filter((r) => r.kind !== "conflict") };
  assert.equal(afterUpdateOf(started, tasks, ownEdges([], tasks), "h2", null, null)?.[k]?.state, "holds", "the newest run of the update decides: its merge holds");
});

test("a run's end and a review move only what they prove", () => {
  const head = "h3";
  const task = (kind: Task["kind"], trigger: Task["trigger"]): Task => ({
    id: 7, item: key(1), kind, scope: null, pushes: true, instruction: kind === "do" ? "rename it" : null, trigger, requestedBy: null, headAtStart: "h2",
    state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt: T0, endedAt: null,
  });
  const pushed = { end: "outcome" as const, outcome: "pushed" as const, result: { summary: "done" }, pushedHead: head };
  const ended: ItemEvent = { item: key(1), at: at(1), kind: "run-ended", taskId: 7, runId: 1 };
  const part = { n: 1, title: "Handle the empty list", source: "review" as const, blocking: true, state: "planned" as const };
  const base = rowOf(1, { state: "working", goal: "merge", acceptedHead: "h1", parts: [part] });

  // A person's do from a head the author pushed after the accepted one leaves the author's commits to check 8.
  assert.equal(applyIntent(base, ended, { facts: null, task: task("do", {}), end: pushed, startAccepted: false }).row.acceptedHead, "h1");
  assert.equal(applyIntent(base, ended, { facts: null, task: task("do", {}), end: pushed, startAccepted: true }).row.acceptedHead, head);
  // A fix's push fixes its parts even when its report lists none.
  assert.equal(applyIntent(base, ended, { facts: null, task: task("fix", { parts: [1] }), end: pushed, startAccepted: true }).row.parts[0]?.state, "fixed");

  // Every end with words for the maintainer posts them, named with the model; a do that changed nothing posts its summary.
  const posted = (t: Task, end: RunEnd) => applyIntent(base, ended, { facts: null, task: t, end, startAccepted: true }).effects.filter((e) => e.kind === "comment");
  const replied = (outcome: "pushed" | "needs-decision" | "nothing-to-do", reply?: string): RunEnd =>
    ({ end: "outcome", outcome, result: { summary: "the summary", model: "m1", ...(reply && { reply }) }, ...(outcome === "pushed" && { pushedHead: head }) });
  const [push] = posted(task("do", {}), replied("pushed", "renamed, and a note"));
  assert.deepEqual(push && push.kind === "comment" && [push.body, push.note?.model], ["renamed, and a note", "m1"]);
  assert.equal(posted({ ...task("review", {}), scope: "full", pushes: false }, replied("needs-decision", "the review")).length, 1);
  assert.equal(posted(task("do", {}), replied("nothing-to-do"))[0]?.body, "the summary");
  assert.equal(posted(task("fix", { parts: [1] }), replied("nothing-to-do")).length, 0);

  // A refusal only a person can clear goes with their approval, not with a comment review.
  const refused = rowOf(1, { state: "asking", goal: "merge", mergeRefused: { head: "h1", at: T0, reason: "review required", canClear: false } });
  const review = (state: string): ItemEvent => ({ item: key(1), at: at(1), key: `review:${state}`, kind: "review-submitted", reviewer: "zoe", state });
  assert.equal(applyIntent(refused, review("COMMENTED"), { facts: null }).row.mergeRefused?.reason, "review required");
  assert.equal(applyIntent(refused, review("APPROVED"), { facts: null }).row.mergeRefused, null);
});

test("an approved item's full review plans the findings its recommendation fixes, and a fix of those that cannot go on lists them again", () => {
  const by = { login: "mira", at: T0, via: "github" as const };
  const task = (kind: Task["kind"], scope: Task["scope"], trigger: Task["trigger"]): Task => ({
    id: 7, item: key(1), kind, scope, pushes: kind !== "review", instruction: null, trigger, requestedBy: null, headAtStart: "h1",
    state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt: T0, endedAt: null,
  });
  const ended: ItemEvent = { item: key(1), at: at(1), kind: "run-ended", taskId: 7, runId: 1 };
  // The review's third finding had no title and was dropped: the others keep the numbers the review gave them.
  const finding = (n: number, title: string, blocking: boolean) => ({ n, title, detail: "", blocking, file: "src/lib.rs", line: n });
  const review: RunEnd = { end: "outcome", outcome: "replied", result: {
    summary: "one regression and two small things",
    findings: [finding(1, "Breaks the empty list", true), finding(2, "Rework the parser", false), finding(4, "Doc comment on the wrong item", false)],
    recommendation: { text: "Fix 1 and 4, then merge.", commands: [{ word: "fix", parts: [1, 4] }, { word: "merge", fullReview: false }] },
  } };
  const states = (row: ItemRow) => row.parts.map((p) => `${p.n}:${p.state}`);
  const approved = rowOf(1, { state: "working", goal: "merge", fullReview: true, started: by, approved: by, acceptedHead: "h1" });
  const reviewed = applyIntent(approved, ended, { facts: null, task: task("review", "full", {}), end: review }).row;
  assert.deepEqual(states(reviewed), ["1:planned", "2:listed", "4:planned"], "the recommended fix is planned with the blocker; the rest is a follow-up");
  const asked = applyIntent({ ...approved, goal: "review", approved: null }, ended, { facts: null, task: task("review", "full", {}), end: review }).row;
  assert.deepEqual(states(asked), ["1:listed", "2:listed", "4:listed"], "goal review asks the recommendation instead");

  const twice = { applyCommands, retryRule: () => ({ type: "failed-twice" as const, tries: 2, why: "it failed" }) };
  const failed: RunEnd = { end: "outcome", outcome: "failed", why: "the gate refused" };
  const cannot: RunEnd = { ...failed, cannot: { rule: "protected-file", detail: ".github/workflows/ci.yml" } };
  const fix = (scope: number[], end: RunEnd) => applyIntent(reviewed, ended, { facts: null, task: task("fix", null, { parts: scope }), end, fns: twice });
  for (const [why, end] of [["failed twice", failed], ["needs a protected file", cannot], ["made no progress twice", { end: "outcome", outcome: "nothing-to-do", result: { summary: "nothing" } }]] as const) {
    const alone = fix([4], end);
    assert.equal(alone.row.parts[2]?.state, "listed", `a recommended part whose fix ${why} is listed again`);
    assert.ok(!alone.asks.length && !alone.failedTwice, `and its fix ${why} asks nobody: the merge goes on`);
  }
  const own = fix([4], { ...failed, own: true });
  assert.equal(own.row.parts[2]?.state, "planned", "AutoCraft's own failure keeps it planned for new code");
  const mixed = fix([1, 4], failed);
  assert.deepEqual(states(mixed.row), ["1:planned", "2:listed", "4:listed"]);
  assert.equal(mixed.failedTwice?.ask.kind, "failed-twice", "a blocker that failed twice still asks");
  assert.equal(fix([1, 4], cannot).asks.length, 0, "a blocker beside it is tried alone first before the protected file is asked about");
});

test("a fix-up and a review and implement sent before the review carry on from its end without asking, and never approve the merge", () => {
  const by = { login: "mira", at: T0, via: "github" as const };
  const ended: ItemEvent = { item: key(1), at: at(1), kind: "run-ended", taskId: 7, runId: 1 };
  const reviewTask = (scope: Task["scope"]): Task => ({
    id: 7, item: key(1), kind: "review", scope, pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: "h1",
    state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt: T0, endedAt: null,
  });
  const live = { pushing: null, readOnly: [] };

  // A fix-up on a PR nobody started: the full review's findings are planned for fixing, apart from code that belongs upstream.
  const pr = applyCommands(rowOf(1), [{ word: "fix", parts: null }], by, { question: null, head: "h1", live }).row;
  assert.deepEqual([pr.goal, pr.approved], ["review", null]);
  const finding = (n: number, title: string, upstream?: string) => ({ n, title, detail: "", blocking: false, file: "src/lib.rs", line: n, ...(upstream && { placement: { upstream, issueIn: "upstream" as const } }) });
  const review: RunEnd = { end: "outcome", outcome: "replied", result: {
    summary: "two small things", findings: [finding(1, "Rename the helper"), finding(2, "Move the parser upstream", "lib"), finding(3, "Doc comment")],
    recommendation: { text: "Merge.", commands: [{ word: "merge", fullReview: false }] },
  } };
  const fixed = applyIntent({ ...pr, state: "working" }, ended, { facts: null, task: reviewTask("full"), end: review }).row;
  assert.deepEqual(fixed.parts.filter((p) => p.state === "planned").map((p) => p.n), [1, 3]);
  assert.ok(fixed.parts.every((p) => !p.recommended), "the fixes are the person's: a failure asks them");
  assert.deepEqual([fixed.goal, fixed.approved, fixed.afterReview], ["review", null, null]);
  // With a merge approval only what blocks or what the recommendation fixes is planned; the rest are follow-ups.
  const merging = applyCommands(rowOf(1), [{ word: "fix", parts: null }, { word: "merge", fullReview: false }], by, { question: null, head: "h1", live }).row;
  const recFix: RunEnd = { ...review, result: { ...review.result!, recommendation: { text: "Fix 1, then merge.", commands: [{ word: "fix", parts: [1] }, { word: "merge", fullReview: false }] } } };
  const approvedFix = applyIntent({ ...merging, state: "working" }, ended, { facts: null, task: reviewTask("full"), end: recFix }).row;
  assert.deepEqual(approvedFix.parts.filter((p) => p.state === "planned").map((p) => p.n), [1]);
  const plain = applyCommands(rowOf(1), [{ word: "review" }], by, { question: null, head: "h1", live }).row;
  assert.ok(applyIntent({ ...plain, state: "working" }, ended, { facts: null, task: reviewTask("full"), end: review }).row.parts.every((p) => p.state === "listed"), "a review alone plans nothing");

  // Review and implement on an issue: the issue review runs first; its recommendation to implement starts the implementation.
  const issue = applyCommands(rowOf(1, { kind: "issue" }), [{ word: "implement", thenMerge: false, reviewFirst: true }], by, { question: null, head: null, live }).row;
  assert.equal(issue.goal, "review");
  const issueReview = (commands: Command[]): RunEnd => ({ end: "outcome", outcome: "replied", result: { summary: "reviewed", recommendation: { text: "Implement it.", commands } } });
  const after = (commands: Command[]) => applyIntent({ ...issue, state: "working" }, ended, { facts: null, task: reviewTask("issue"), end: issueReview(commands) }).row;
  assert.equal(after([{ word: "implement", thenMerge: false }]).goal, "implement");
  assert.equal(after([{ word: "close", reason: { as: "not-planned" } }]).goal, "review", "any other recommendation comes back to the person");
});

test("a fix-up or a review and implement on an item whose review has ended acts on it at once, with no new review", () => {
  const mira = { login: "mira", at: T0, via: "github" as const };
  const by = { ...mira, at: at(5) };
  const live = { pushing: null, readOnly: [] };
  const ended = (recommendation: Recommendation | null = null) => ({ question: null, head: "h1", live, reviewed: { ended: true, recommendation } });

  // The full review since the start left nothing open: no review is promised and nothing waits on one.
  const pr = rowOf(1, { state: "asking", goal: "review", started: mira, acceptedHead: "h1" });
  const fixUp = applyCommands(pr, [{ word: "fix", parts: null }], by, ended());
  assert.deepEqual([fixUp.row.goal, fixUp.row.afterReview, fixUp.row.approved], ["review", null, null]);
  assert.notEqual(fixUp.line, applyCommands(pr, [{ word: "fix", parts: null }], by, { question: null, head: "h1", live }).line);

  // An ended issue review's recommendation decides at once.
  const issue = rowOf(2, { kind: "issue", state: "asking", goal: "review", started: mira });
  const reviewFirst: Command[] = [{ word: "implement", thenMerge: false, reviewFirst: true }];
  const implement = applyCommands(issue, reviewFirst, by, ended({ text: "Implement it.", commands: [{ word: "implement", thenMerge: false, instructions: "store it per document" }] })).row;
  assert.deepEqual([implement.goal, implement.afterReview], ["implement", null]);
  assert.ok(implement.parts.some((p) => p.source === "person" && p.state === "planned"), "the recommendation's instructions go with it");
  const other = applyCommands(issue, reviewFirst, by, ended({ text: "Ask the reporter.", commands: [{ word: "ask-author" }] })).row;
  assert.deepEqual([other.goal, other.afterReview], ["review", null], "any other recommendation comes back to the person");
});

test("a merge car's CI fix that cannot go on ends failed and asks nobody: the car goes on with no fix", () => {
  const trigger: Task["trigger"] = { failingChecks: ["docs"], carFix: { car: 3, tip: "t1", base: "b1" } };
  const task: Task = {
    id: 7, item: key(1), kind: "ci-fix", scope: null, pushes: true, instruction: null, trigger, requestedBy: null, headAtStart: "h1",
    state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt: T0, endedAt: null,
  };
  const ended: ItemEvent = { item: key(1), at: at(1), kind: "run-ended", taskId: 7, runId: 1 };
  const row = rowOf(1, { state: "working", goal: "merge", acceptedHead: "h1" });
  const block = { rule: "protected-file" as const, detail: ".github/workflows/ci.yml" };
  const refused: RunEnd = { end: "outcome", outcome: "failed", why: "the gate refused", cannot: block };
  const fromRetry = { applyCommands, retryRule: () => ({ type: "cannot" as const, block }) };
  for (const it of [
    applyIntent(row, ended, { facts: null, task, end: refused }),
    applyIntent(row, ended, { facts: null, task, end: { end: "outcome", outcome: "failed", why: "lint" }, fns: fromRetry }),
  ]) {
    assert.equal(it.asks.length, 0, "nobody is asked");
    assert.ok(it.moves.some((m) => m.id === 7 && m.patch.state === "done" && m.patch.outcome === "failed"), "the fix ends failed");
  }
});
