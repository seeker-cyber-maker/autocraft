// How a refused merge ends (src/merge/index.ts, src/item/next.ts): a rule only a person can satisfy asks, a failure of GitHub or the
// network is tried again at a time, a PR behind the default branch goes to the next batch at once, passes share the day's limit at
// the merge call, and a mergeable state GitHub never computes is requested once and then updates the branch. None of them waits for an
// event that may never come.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { runQueue, type MergeEvent } from "../src/merge/adapter.ts";
import type { MergeDeps } from "../src/merge/index.ts";
import { freeMergeRoom, holdMergeRoom } from "../src/merge/day-limit.ts";
import { noteUnknown, requestUnknown, stuckHeads, READS_BEFORE_REQUEST } from "../src/merge/mergeable.ts";
import type { PrChecks } from "../src/github/pr-checks.ts";
import { next } from "../src/item/next.ts";
import { AUTO_RULE, type ItemRow, type PrFacts } from "../src/item/contract.ts";
import { installFactsDeps } from "../src/item/facts.ts";
import { T0, T1, world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => { current?.close(); current = null; installFactsDeps({}); });

/** Tracked repo "app" with open green PRs queued for a direct merge by next(), the item core on. */
async function setup(numbers: number[]): Promise<World> {
  const w = (current = await (await world()).repo());
  installFactsDeps({ freshness: async () => ({ fresh: true }), sensitive: async () => [] });
  for (const n of numbers) {
    await w.pr(n);
    await w.db.prepare("UPDATE items SET base_ref = 'main' WHERE repo = 'app' AND number = ?").run(n);
    await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, accepted_head, wait_kind, wait_ref, wait_since, merge_head, merge_mode, merge_queued_at, updated_at)
      VALUES ('app', ?, 'pr', 'waiting', 'merge', ?, ?, ?, 'ci', 'queue:app', ?, ?, 'direct', ?, ?)`).run(n, AUTO_RULE, T0, `sha${n}`, T0, `sha${n}`, T0, T0);
    await w.db.prepare(`INSERT INTO tasks (repo, number, kind, scope, pushes, trigger, head_at_start, state, outcome, created_at, ended_at)
      VALUES ('app', ?, 'review', 'final', 0, '{}', ?, 'done', 'replied', ?, ?)`).run(n, `sha${n}`, T0, T0);
  }
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();
  return w;
}

/** Queues exactly `numbers` at their heads, as next() would have: the pass reads the queue from item_state. */
async function queue(w: World, numbers: number[]): Promise<void> {
  await w.db.prepare("UPDATE item_state SET merge_head = NULL, merge_mode = NULL, merge_queued_at = NULL WHERE repo = 'app'").run();
  for (const n of numbers) await w.db.prepare("UPDATE item_state SET merge_head = ?, merge_mode = 'direct', merge_queued_at = ? WHERE repo = 'app' AND number = ?").run(`sha${n}`, T0, n);
}

/** One pass with the merge command answering `stderr` (exit 1), or merging when it is null; returns the refusals it reported. */
async function pass(w: World, numbers: number[], stderr: string | null, over: Partial<MergeDeps> = {}) {
  const events: MergeEvent[] = [];
  const merge: MergeDeps = { ...w.gh.mergeDeps(), ...(stderr === null ? {} : { run: async () => ({ code: 1, stdout: "", stderr }) }), ...over };
  await queue(w, numbers);
  await runQueue(w.db, "app", { id: 1, resumes: 0 }, { merge, batch: w.gh.batchDeps(), log: () => {}, apply: async (e) => { events.push(e); } });
  return events.filter((e): e is Extract<MergeEvent, { kind: "refused" }> => e.kind === "refused");
}

test("a rule only a person can satisfy asks; GitHub's own failure is tried again later; an unclear refusal never asks", async () => {
  const w = await setup([1, 2, 3]);
  const [person] = await pass(w, [1], "safe-merge: gh pr merge failed: At least 1 approving review is required by reviewers with write access.");
  assert.equal(person?.canClear, false, "a required review is a person's to clear");
  assert.equal(person?.retryAt, undefined);

  const [transient] = await pass(w, [2], "safe-merge: gh pr merge failed: HTTP 502: Bad Gateway");
  assert.ok(transient?.canClear && transient.retryAt && transient.retryAt > new Date(T1).toISOString(), "a 502 is tried again at a later time");
  const [again] = await pass(w, [2], "safe-merge: gh pr merge failed: HTTP 502: Bad Gateway");
  assert.ok(again?.retryAt && again.retryAt > transient.retryAt, "and later each time it repeats at the head");

  const [unclear] = await pass(w, [3], "safe-merge: something new");
  assert.ok(unclear?.canClear && unclear.retryAt, "a reason that says nothing yet is tried again at a time");
  const [repeated] = await pass(w, [3], "safe-merge: something new");
  assert.ok(repeated?.canClear && repeated.retryAt && repeated.retryAt > unclear.retryAt!, "the same refusal again is tried again later, not taken for a person's rule");
  await pass(w, [3], "safe-merge: something new");
  const [past] = await pass(w, [3], "safe-merge: something new");
  assert.ok(past?.canClear && past.retryAt === undefined, "past its series it waits on GitHub for any change to the PR, still no question");
});

test("a PR whose CI the default branch outran is refused as stale, and next() sends it to the next batch at once", async () => {
  const w = await setup([4]);
  const [stale] = await pass(w, [4], null, { freshness: async () => ({ fresh: false, why: "main changed src/a.ts" }) });
  assert.equal(stale?.stale, true);
  assert.deepEqual(w.gh.writesOf("merge"), [], "not merged on CI that does not hold");

  const refused = { reason: stale!.reason, canClear: true, at: T1, missingToken: false, stale: true };
  // The mirror's default-branch head has not moved yet, so the freshness rule still reads fresh: the refusal decides.
  const n = next(facts({ merge: { ...MERGE, refused } }));
  assert.ok(n.type === "merge" && n.mode === "batch", "the refusal sends it to the batch, not to another direct try");
});

test("passes merging at the same moment share the day's merge limit", async () => {
  const w = await setup([]);
  await w.db.prepare("UPDATE stage_limits SET per_day = 1 WHERE step = 'merge'").run();
  const at = new Date(T1);
  // Two repos' passes reach their merge calls together: only one gets the last PR of today's room.
  const both = await Promise.all([holdMergeRoom(w.db, 1, at), holdMergeRoom(w.db, 1, at)]);
  assert.deepEqual(both.sort(), [false, true]);
  freeMergeRoom(1);
  assert.equal(await holdMergeRoom(w.db, 1, at), true, "given back once the call ended");
  freeMergeRoom(1);
});

test("a timed refusal waits as a backoff until its time, then the merge is tried again", () => {
  const refused = { reason: "safe-merge: HTTP 502", canClear: true, at: NOW, missingToken: false, retryAt: "2026-11-29T10:10:00.000Z" };
  const waiting = next(facts({ merge: { ...MERGE, refused } }));
  assert.ok(waiting.type === "wait" && waiting.wait.kind === "backoff" && waiting.wait.until === refused.retryAt);
  const due = next(facts({ now: "2026-11-29T10:11:00.000Z", merge: { ...MERGE, refused } }));
  assert.ok(due.type === "merge" && due.mode === "direct");
});

test("an unknown mergeable state is requested once after a run of reads, then the branch is updated once", async () => {
  const w = (current = await (await world()).repo());
  const read = (mergeable: string | null, head = "sha9"): PrChecks[] => [{ repo: "app", number: 9, head_oid: head, state: "OPEN", is_draft: false, overall: "success", checks: [], mergeable, maintainer_can_modify: true }];
  let due: number[] = [];
  for (let i = 0; i < READS_BEFORE_REQUEST; i++) due = await noteUnknown(w.db, "app", read("UNKNOWN"), T1);
  assert.deepEqual(due, [9], "requested after the run of unknown reads");
  let asked = 0;
  const r = await requestUnknown(w.db, "app", due, async () => { asked++; return null; });
  assert.deepEqual(r.stuck.map((s) => s.number), [9]);
  assert.deepEqual(await noteUnknown(w.db, "app", read("UNKNOWN"), T1), [], "once per head");
  assert.equal(asked, 1);
  assert.ok((await stuckHeads(w.db, new Map([["app#9", "sha9"]]))).has("app#9"));
  assert.equal((await stuckHeads(w.db, new Map([["app#9", "sha10"]]))).size, 0, "a new head is not stuck");

  const stuck = { ...MERGE, mergeable: "unknown" as const, mergeableStuck: true };
  const first = next(facts({ merge: stuck }));
  assert.ok(first.type === "start-task" && first.task.kind === "update", "the update gives GitHub a new head to compute");
  const after = next(facts({ merge: stuck, tries: { update: { work: 1, nothingToDo: true } } as PrFacts["tries"] }));
  assert.ok(after.type === "wait" && after.wait.kind === "github", "after one update it waits on GitHub, re-read every minute");

  await noteUnknown(w.db, "app", read("MERGEABLE"), T1);
  assert.equal((await stuckHeads(w.db, new Map([["app#9", "sha9"]]))).size, 0, "a known state drops the mark");
});

// ---- next() facts -------------------------------------------------------------------------------------------------------------

const NOW = "2026-11-29T10:00:00.000Z";
const MIRA = { login: "mira", at: "2026-11-29T09:00:00.000Z", via: "github" as const };
const MERGE: PrFacts["merge"] = { batch: null, behind: null, mergeable: "mergeable", inFlight: null, refused: null, approverCanWrite: true, approverToken: true, humanRule: null, failedAlone: null };

/** An approved PR with green, fresh CI and a done final review: next() merges it unless `over` says otherwise. */
function facts(over: Partial<PrFacts> = {}): PrFacts {
  const row: ItemRow = {
    item: { repo: "acme/widget", number: 7 }, kind: "pr", state: "waiting", goal: "merge", fullReview: false, started: MIRA, approved: MIRA,
    acceptedHead: "aaa1111", seenHead: null, weight: 5, parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null,
    mergeRefused: null, triesSince: null, wait: null, parked: null, prNumber: null, redMain: null, ignored: [], version: 1, updatedAt: NOW,
  };
  const ready = { first: "mira", ready: true };
  return {
    kind: "pr", item: row.item, row, now: NOW, question: null, live: { pushing: null, readOnly: [] },
    tries: {}, runner: { review: ready, fix: ready, "ci-fix": ready, conflict: ready, implement: ready }, ownRunners: {}, repins: {},
    pods: { workspace: true, build: true }, paused: {}, infra: {},
    github: { state: "open", draft: false, head: "aaa1111", base: "main", defaultBranch: "main", author: "lee", authorActiveAt: null, fork: false, maintainerCanModify: true },
    landing: { to: "branch", why: null, resolution: null },
    redMain: null,
    ci: { head: "aaa1111", state: "green", total: 4, running: 0, failing: [], failingChecks: [], failingRunIds: [], transient: false, rerunsAtHead: 0, noNewFailures: true, fresh: true, forkRunsAwaiting: false, forkApprovalRefused: null, touchesWorkflows: false },
    review: { headAccepted: true, fullCovered: true, finalCovered: true, reviewDone: true, lastReviewTaskId: null, recommendation: null },
    merge: MERGE,
    ...over,
  };
}
