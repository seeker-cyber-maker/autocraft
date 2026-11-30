// next(): the PR path and the issue path of design 2.7 and 2.8, the red-main PR rules of 4.4, and totality (I6): every
// result is one of the five variants, and a wait always names its kind, ref and start.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { AUTO_RULE, WAIT_KINDS, type Facts, type IssueFacts, type ItemRow, type Next, type PrFacts, type Question } from "../src/item/contract.ts";
import { next } from "../src/item/next.ts";
import { pausesOf, podsOf, pushesBetween, reviewFacts } from "../src/item/facts.ts";
import type { EnvRecord } from "../src/data/build/index.ts";
import { applyIntent } from "../src/item/reduce.ts";
import { endsWithoutProgress } from "../src/data/task/index.ts";
import type { Task, TaskKind } from "../src/task/contract.ts";
import type { Command } from "../src/commands/contract.ts";

const NOW = "2026-11-29T10:00:00.000Z";
const REPO = "acme/widget";
const MIRA = { login: "mira", at: "2026-11-29T09:00:00.000Z", via: "github" as const };

function row(over: Partial<ItemRow> = {}): ItemRow {
  return {
    item: { repo: REPO, number: 7 }, kind: "pr", state: "idle", goal: null, fullReview: false, started: null, approved: null,
    acceptedHead: "aaa1111", seenHead: null, weight: 5, parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null,
    mergeRefused: null, triesSince: null, wait: null, parked: null, prNumber: null, redMain: null, ignored: [], version: 1, updatedAt: NOW, ...over,
  };
}

const ready = { first: "mira", ready: true };

function pr(over: Partial<PrFacts> = {}): PrFacts {
  const base: PrFacts = {
    kind: "pr", item: { repo: REPO, number: 7 }, row: row(), now: NOW, question: null, live: { pushing: null, readOnly: [] },
    tries: {}, runner: { review: ready, fix: ready, "ci-fix": ready, conflict: ready, implement: ready }, ownRunners: {}, repins: {},
    pods: { workspace: true, build: true }, paused: {}, infra: {},
    github: { state: "open", draft: false, head: "aaa1111", base: "main", defaultBranch: "main", author: "lee", authorActiveAt: null, fork: false, maintainerCanModify: true },
    landing: { to: "branch", why: null, resolution: null },
    redMain: null,
    ci: { head: "aaa1111", state: "green", total: 4, running: 0, failing: [], failingChecks: [], failingRunIds: [], transient: false, rerunsAtHead: 0, noNewFailures: true, fresh: true, forkRunsAwaiting: false, forkApprovalRefused: null, touchesWorkflows: false },
    review: { headAccepted: true, fullCovered: false, finalCovered: false, reviewDone: false, lastReviewTaskId: null, recommendation: null },
    merge: { batch: null, behind: null, mergeable: "mergeable", inFlight: null, refused: null, approverCanWrite: true, approverToken: true, humanRule: null, failedAlone: null },
  };
  return { ...base, ...over };
}

function issue(over: Partial<IssueFacts> = {}): IssueFacts {
  const base: IssueFacts = {
    kind: "issue", item: { repo: REPO, number: 9 }, row: row({ item: { repo: REPO, number: 9 }, kind: "issue", acceptedHead: null }), now: NOW,
    question: null, live: { pushing: null, readOnly: [] }, tries: {}, runner: { review: ready, implement: ready }, ownRunners: {}, repins: {},
    pods: { workspace: true, build: true }, paused: {}, infra: {},
    github: { state: "open", author: "lee", authorActiveAt: null, defaultBranch: "main", defaultHead: "fff0000" },
    reviewDone: false, review: null, implementationPr: null, closeRefused: null,
  };
  return { ...base, ...over };
}

function task(kind: TaskKind, over: Partial<Task> = {}): Task {
  return {
    id: 41, item: { repo: REPO, number: 7 }, kind, scope: null, pushes: kind !== "review", instruction: null, trigger: {}, requestedBy: null,
    headAtStart: "aaa1111", state: "queued", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null,
    sessionId: null, createdAt: NOW, endedAt: null, ...over,
  };
}

/** I6 and I3: one of the five variants, and a wait names its kind, ref and start. */
function wellFormed(n: Next): Next {
  assert.ok(["start-task", "merge", "wait", "ask", "done"].includes(n.type), `unknown variant ${n.type}`);
  const waits = n.type === "wait" ? [n.wait] : n.type === "merge" ? [n.hold] : n.type === "start-task" && n.hold !== "harness" ? [n.hold] : [];
  for (const w of waits) {
    assert.ok((WAIT_KINDS as readonly string[]).includes(w.kind));
    assert.ok(w.ref.length > 0 && w.since.length > 0);
  }
  return n;
}

function decide(f: Facts): Next {
  return wellFormed(next(f));
}

const approved = (over: Partial<ItemRow> = {}) => row({ goal: "merge", approved: MIRA, started: MIRA, ...over });

describe("next() on a pull request", () => {
  test("walks an approved PR from the command to the merge", () => {
    const idle = decide(pr());
    assert.ok(idle.type === "done" && idle.state === "idle");

    // `merge`: no full review, so the final check starts first, on the approver's runner.
    const final = decide(pr({ row: approved() }));
    assert.ok(final.type === "start-task" && final.task.kind === "review" && final.task.scope === "final");
    assert.ok(final.hold !== "harness" && final.hold.kind === "runner" && final.hold.ref === "login:mira");

    // While the review runs the item is working.
    const running = decide(pr({ row: approved(), live: { pushing: null, readOnly: [{ task: task("review"), claimed: true }] } }));
    assert.ok(running.type === "done" && running.state === "working");

    // A blocking finding planned as part 1 starts a fix of exactly that part.
    const parts = [{ n: 1, title: "Null check", source: "review" as const, blocking: true, state: "planned" as const }];
    const covered = { headAccepted: true, fullCovered: false, finalCovered: true, reviewDone: false, lastReviewTaskId: 40, recommendation: null };
    const fix = decide(pr({ row: approved({ parts }), review: covered }));
    assert.ok(fix.type === "start-task" && fix.task.kind === "fix" && fix.task.pushes);
    assert.deepEqual(fix.task.trigger.parts, [1]);

    // A queued fix in backoff waits backoff, until its time.
    const backoff = decide(pr({ row: approved({ parts }), review: covered, live: { pushing: { task: task("fix", { notBefore: "2026-11-29T10:05:00.000Z", infraFailures: 1 }), claimed: false }, readOnly: [] } }));
    assert.ok(backoff.type === "wait" && backoff.wait.kind === "backoff" && backoff.wait.until > NOW);

    // A claimed read-only task beside a queued push keeps the item working (I2), whether the push waits on a backoff or a
    // runner; a push the harness can start now still starts.
    const beside = (push: Task) => decide(pr({ row: approved({ parts }), review: covered, live: { pushing: { task: push, claimed: false }, readOnly: [{ task: task("review", { id: 42 }), claimed: true }] } }));
    for (const push of [task("fix", { notBefore: "2026-11-29T10:05:00.000Z", infraFailures: 1 }), task("fix")]) {
      const n = beside(push);
      assert.ok(n.type === "done" && n.state === "working", JSON.stringify(n));
    }
    const update = beside(task("update"));
    assert.ok(update.type === "start-task" && update.hold === "harness" && update.task.kind === "update");

    // Pushed: the part is fixed and CI runs at the new head.
    const fixed = [{ ...parts[0], state: "fixed" as const }];
    const at = (ci: Partial<PrFacts["ci"]>, merge: Partial<PrFacts["merge"]> = {}) =>
      pr({ row: approved({ parts: fixed }), review: covered, github: { ...pr().github, head: "bbb2222" }, ci: { ...pr().ci, head: "bbb2222", ...ci }, merge: { ...pr().merge, ...merge } });
    const pending = decide(at({ state: "pending", running: 3 }));
    assert.ok(pending.type === "wait" && pending.wait.kind === "ci" && pending.wait.ref === "head:bbb2222");

    // A transient red reruns the failed jobs, once per call, then a real red starts ci-fix.
    const flaky = decide(at({ state: "red", transient: true, failingRunIds: ["r1"], failingChecks: ["test"], noNewFailures: false }));
    assert.ok(flaky.type === "wait" && flaky.wait.kind === "ci" && flaky.effects.some((e) => e.kind === "rerun-failed"));
    const red = decide(at({ state: "red", transient: true, rerunsAtHead: 2, failingRunIds: ["r1"], failingChecks: ["test"], failing: [{ id: "t9" }], noNewFailures: false }));
    assert.ok(red.type === "start-task" && red.task.kind === "ci-fix");
    assert.deepEqual(red.task.trigger.failingTests, ["t9"]);

    // Red with only the default branch's failures counts as green; stale CI joins the next batch.
    const stale = decide(at({ state: "red", failing: [{ id: "t3" }], failingChecks: ["test"], noNewFailures: true, fresh: false }));
    assert.ok(stale.type === "merge" && stale.mode === "batch" && stale.hold.kind === "ci" && stale.hold.ref === `queue:${REPO}`);
    const inBatch = decide(at({ fresh: false }, { batch: { id: 3, ref: "batch-3" } }));
    assert.ok(inBatch.type === "merge" && inBatch.hold.ref === "batch:3");

    // Fresh: GitHub's mergeable state, then the approver's token, then the direct merge.
    const unknown = decide(at({}, { mergeable: "unknown" }));
    assert.ok(unknown.type === "wait" && unknown.wait.kind === "github");
    const token = decide(at({}, { approverToken: false }));
    assert.ok(token.type === "wait" && token.wait.kind === "access" && token.wait.ref === "login:mira");
    const merge = decide(at({}));
    assert.ok(merge.type === "merge" && merge.mode === "direct" && merge.head === "bbb2222");

    const flying = decide(at({}, { inFlight: { head: "bbb2222", since: NOW } }));
    assert.ok(flying.type === "done" && flying.state === "working");
    const merged = decide(pr({ row: approved(), github: { ...pr().github, state: "merged" } }));
    assert.ok(merged.type === "done" && merged.state === "merged");
  });

  test("a fork's branch that cannot take the default branch's workflow changes merges through a batch; a conflict is resolved for it, and only a failed resolution asks the author", () => {
    const covered = { ...pr().review, finalCovered: true };
    const fork = { ...pr().github, fork: true };
    const skipped = { to: "own-side" as const, why: "fork-workflows" as const, resolution: null };
    // CI red with failures the default branch brought in and fixed since: the update pushed nothing, so a batch tests the PR on it.
    const red = { ...pr().ci, state: "red" as const, failing: [{ id: "t1" }], failingChecks: ["test"], noNewFailures: false, fromDefault: "ccc3333" };
    const updated = decide(pr({ row: approved(), review: covered, github: fork, ci: red }));
    assert.ok(updated.type === "start-task" && updated.task.kind === "update");
    const batched = decide(pr({ row: approved(), review: covered, github: fork, ci: red, landing: skipped }));
    assert.ok(batched.type === "merge" && batched.mode === "batch", "no second update and no CI fix of the default branch's failures");

    // Conflicting: the conflict is resolved on AutoCraft's side for a batch, and nobody is asked.
    const conflicting = { ...pr().merge, mergeable: "conflicting" as const };
    const resolve = decide(pr({ row: approved(), review: covered, github: fork, merge: conflicting, landing: skipped }));
    assert.ok(resolve.type === "start-task" && resolve.task.kind === "conflict" && resolve.task.trigger.batchResolve === true);
    // The same for a branch GitHub refused AutoCraft's push on for good (a fork with edits by maintainers off).
    const denied = { to: "own-side" as const, why: "edits-off" as const, resolution: null };
    const viaDenied = decide(pr({ row: approved(), review: covered, github: fork, merge: conflicting, landing: denied }));
    assert.ok(viaDenied.type === "start-task" && viaDenied.task.kind === "conflict" && viaDenied.task.trigger.batchResolve === true);
    const cleanDenied = decide(pr({ row: approved(), review: covered, github: fork, ci: { ...pr().ci, fresh: true }, landing: denied }));
    assert.ok(cleanDenied.type === "merge" && cleanDenied.mode === "batch", "a clean merge the branch refused goes to a batch");
    // Resolved: the batch merges the head with it, whatever the PR's own CI says (GitHub runs none on a conflicting PR).
    const resolution = { ...skipped, resolution: { commit: "eee5555", base: "ccc3333", at: "2026-11-29T09:30:00.000Z" } };
    const none = { ...pr().ci, state: "unreported" as const, total: 0 };
    const queued = decide(pr({ row: approved(), review: covered, github: fork, merge: conflicting, ci: none, landing: resolution }));
    assert.ok(queued.type === "merge" && queued.mode === "batch");
    // A batch found the resolution no longer merging with the default branch: it is made again.
    const stale = { ...conflicting, refused: { reason: "its conflict resolution does not merge", canClear: true, at: "2026-11-29T09:40:00.000Z", missingToken: false, stale: true, conflict: { main: "fff6666", commit: "eee5555" } } };
    const again = decide(pr({ row: approved(), review: covered, github: fork, merge: stale, ci: none, landing: resolution }));
    assert.ok(again.type === "start-task" && again.task.kind === "conflict" && again.task.trigger.batchResolve === true);
    // A refusal of an older resolution, whenever it arrives, leaves the newer one to the batch.
    const older = { ...stale, refused: { ...stale.refused, conflict: { main: "fff6666", commit: "ddd4444" } } };
    const kept = decide(pr({ row: approved(), review: covered, github: fork, merge: older, ci: none, landing: resolution }));
    assert.ok(kept.type === "merge" && kept.mode === "batch");

    // Two failed resolutions at the head: the author is asked once per head and the item waits for their push.
    const failed = { head: "aaa1111", since: null, work: 2, infra: 0 };
    const asked = decide(pr({ row: approved(), review: covered, github: fork, merge: conflicting, landing: skipped, tries: { conflict: failed } }));
    assert.ok(asked.type === "wait" && asked.wait.kind === "author");
    assert.ok(asked.effects.some((e) => e.kind === "ask-author" && /fork/.test(e.body)));
    // A branch in the repo itself is the maintainers' to settle, not the author's.
    const own = decide(pr({ row: approved(), review: covered, github: { ...fork, fork: false }, merge: conflicting, landing: { ...denied, why: null }, tries: { conflict: failed } }));
    assert.ok(own.type === "ask" && own.ask.kind === "cannot" && !/fork/.test(own.ask.text));
    const later = { github: { ...fork, authorActiveAt: "2026-11-29T10:05:00.000Z" }, now: "2026-11-29T10:10:00.000Z" };
    const replied = decide(pr({ row: approved({ wait: asked.wait }), review: covered, ...later, merge: conflicting, landing: skipped, tries: { conflict: failed } }));
    assert.ok(replied.type === "ask" && replied.ask.kind === "cannot", "an author who replied without pushing leaves it to the maintainers");
    // An earlier author wait the author answered (a review's ask) does not stand for this one: the author is asked.
    assert.ok(asked.type === "wait" && asked.wait.kind === "author");
    const review = { ...asked.wait, detail: { what: "push" as const, asked: "Please add the missing tests." } };
    const fresh = decide(pr({ row: approved({ wait: review }), review: covered, ...later, merge: conflicting, landing: skipped, tries: { conflict: failed } }));
    assert.ok(fresh.type === "wait" && fresh.effects.some((e) => e.kind === "ask-author"));
  });

  test("a fork's branch that cannot take the default branch leaves its own red CI to a batch, whose failure gets the CI fix", () => {
    const covered = { ...pr().review, finalCovered: true };
    const fork = { ...pr().github, fork: true };
    // A diff-mode check fails on the stale default branch the fork's own CI tested; the default branch shows no such failure.
    const red = { ...pr().ci, state: "red" as const, failing: [{ id: "lint", check: "lint" }], failingChecks: ["lint"], noNewFailures: false };
    const plain = decide(pr({ row: approved(), review: covered, github: fork, ci: red }));
    assert.ok(plain.type === "start-task" && plain.task.kind === "ci-fix", "no sign of the fork route yet: the own CI gets its fix");
    // Its update or a fix of its own CI recorded that the branch cannot take the default branch: no batch tested the head yet.
    const viaFix = { to: "own-side" as const, why: "fork-workflows" as const, resolution: null };
    const n = decide(pr({ row: approved(), review: covered, github: fork, ci: red, landing: viaFix }));
    assert.ok(n.type === "merge" && n.mode === "batch", "the batch on the current default branch decides");
    assert.equal(endsWithoutProgress({ kind: "ci-fix", scope: null, pushes: true }, "nothing-to-do", { summary: "", landing: { why: "fork-workflows", detail: ".github/workflows/ci.yml" } }), false, "that fix is no failed try");
    // The batch's run of this head failed with the PR alone: that failure is the PR's own, and gets the CI fix.
    const alone = { ...pr().merge, failedAlone: { batch: 8, commit: "ddd4444", summary: null, failing: [{ id: "lint", check: "lint" }] } };
    const fixed = decide(pr({ row: approved(), review: covered, github: fork, ci: { ...red, fresh: false }, merge: alone, landing: viaFix }));
    assert.ok(fixed.type === "start-task" && fixed.task.kind === "ci-fix" && fixed.task.trigger.failedBatch?.id === 8);
  });

  test("author commits, conflicts, fork runs, person-only rules and repeated failures", () => {
    const covered = { ...pr().review, finalCovered: true };
    const delta = decide(pr({ row: approved(), review: { ...covered, headAccepted: false } }));
    assert.ok(delta.type === "start-task" && delta.task.scope === "delta" && delta.task.trigger.from === "aaa1111");

    // A conflict tries a clean merge by the harness first; once that failed at this head, the conflict task.
    const update = decide(pr({ row: approved(), review: covered, merge: { ...pr().merge, mergeable: "conflicting" } }));
    assert.ok(update.type === "start-task" && update.task.kind === "update" && update.hold === "harness");
    const conflict = decide(pr({ row: approved(), review: covered, merge: { ...pr().merge, mergeable: "conflicting" }, tries: { update: { head: "aaa1111", since: null, work: 1, infra: 0 } } }));
    assert.ok(conflict.type === "start-task" && conflict.task.kind === "conflict");

    const fork = decide(pr({ row: approved(), review: covered, ci: { ...pr().ci, state: "unreported", forkRunsAwaiting: true } }));
    assert.ok(fork.type === "wait" && fork.effects.some((e) => e.kind === "approve-runs" && e.as === "mira"));
    const refused = decide(pr({ row: approved(), review: covered, ci: { ...pr().ci, state: "unreported", forkRunsAwaiting: true, forkApprovalRefused: { at: NOW, reason: "forbidden" } } }));
    assert.ok(refused.type === "wait" && refused.wait.kind === "github" && refused.effects.length === 0);

    const human = decide(pr({ row: approved(), review: covered, merge: { ...pr().merge, humanRule: "human-review" } }));
    assert.ok(human.type === "ask" && human.ask.kind === "cannot");

    // Two failed tries of ci-fix at this head: a question, never a third try.
    const red = { ...pr().ci, state: "red" as const, failing: [{ id: "t1" }], noNewFailures: false as const };
    const twice = decide(pr({ row: approved(), review: covered, ci: red, tries: { "ci-fix": { head: "aaa1111", since: null, work: 2, infra: 0 } } }));
    assert.ok(twice.type === "ask" && twice.ask.kind === "failed-twice");

    // An open question decides while its cause holds, and stops deciding once someone else pushed past it.
    const q: Question = { id: 5, item: { repo: REPO, number: 7 }, kind: "decision", text: "Keep it?", recommendation: [], options: [], cause: { kind: "decision", head: "aaa1111", taskId: 40 }, taskId: 40, askedAt: NOW, inbox: ["mira"], state: "open" };
    const asking = decide(pr({ row: approved(), review: covered, question: q }));
    assert.ok(asking.type === "done" && asking.state === "asking");
    const gone = decide(pr({ row: approved(), review: { ...covered, headAccepted: false }, question: q, github: { ...pr().github, head: "ccc3333" } }));
    assert.ok(gone.type === "start-task" && gone.task.scope === "delta");

    // Goal review comes back with one recommendation and never reaches the merge checks.
    const recommend = decide(pr({ row: row({ goal: "review", started: MIRA }), review: { ...covered, fullCovered: true, reviewDone: true, lastReviewTaskId: 40, recommendation: null } }));
    assert.ok(recommend.type === "ask" && recommend.ask.kind === "recommendation");

    const parked = decide(pr({ row: approved({ parked: { kind: "hold", by: "mira", at: NOW } }) }));
    assert.ok(parked.type === "done" && parked.state === "parked");
  });

  test("a person's answers and requests on a reviewed PR", () => {
    const done = { ...pr().review, fullCovered: true, reviewDone: true, lastReviewTaskId: 40, recommendation: { text: "Fix part 1, then merge.", commands: [] } };
    const part = { n: 1, title: "Null check", source: "review" as const, blocking: true };
    // `fix 1` on goal review: the part is made before the recommendation comes back.
    const fix = decide(pr({ row: row({ goal: "review", started: MIRA, parts: [{ ...part, state: "planned" }] }), review: done }));
    assert.ok(fix.type === "start-task" && fix.task.kind === "fix");
    // Then the question is asked from the parts, not from the review's text about the code before the fix.
    const after = decide(pr({ row: row({ goal: "review", started: MIRA, parts: [{ ...part, state: "fixed", fixedAt: "bbb2222" }] }), review: done, github: { ...pr().github, head: "bbb2222" } }));
    assert.ok(after.type === "ask" && after.ask.kind === "recommendation");
    assert.notEqual(after.ask.text, done.recommendation.text);
    assert.ok(after.ask.recommendation.some((c) => c.word === "merge"));

    // A request that waited behind a pushing task starts at the head that task pushed.
    const asked = { item: { repo: REPO, number: 7 }, kind: "do" as const, scope: null, pushes: true, instruction: "rename it", trigger: {}, requestedBy: MIRA, headAtStart: "aaa1111" };
    const request = decide(pr({ row: approved({ requests: [asked] }), github: { ...pr().github, head: "bbb2222" }, ownRunners: { mira: ready } }));
    assert.ok(request.type === "start-task" && request.task.kind === "do" && request.task.headAtStart === "bbb2222");

    // A queued chat waiting on its asker's offline runner does not hold an approved, green PR out of the merge queue.
    const chat = { task: task("do", { pushes: false, requestedBy: MIRA, instruction: "why this change?" }), claimed: false };
    const offline = { first: "mira", ready: false, why: "offline" as const };
    const merging = decide(pr({ row: approved(), review: { ...pr().review, finalCovered: true }, live: { pushing: null, readOnly: [chat] }, ownRunners: { mira: offline } }));
    assert.ok(merging.type === "merge");
    // With no goal the chat is all there is: the item waits for that runner.
    const quiet = decide(pr({ live: { pushing: null, readOnly: [chat] }, ownRunners: { mira: offline } }));
    assert.ok(quiet.type === "wait" && quiet.wait.kind === "runner" && quiet.wait.ref === "login:mira");
  });

  test("a red-main PR's target failures count as red until fixed", () => {
    const redMain = [{ id: "suite::flaky" }];
    const rowRm = approved({ approved: { ...MIRA, via: "red-main" } });
    // No final review: its first task is ci-fix.
    const targets = decide(pr({ row: rowRm, redMain, ci: { ...pr().ci, state: "red", failing: [{ id: "suite::flaky" }], failingChecks: ["test"], noNewFailures: true } }));
    assert.ok(targets.type === "start-task" && targets.task.kind === "ci-fix");
    // Targets fixed; only failures the default branch also has, and not among its targets: it merges.
    const redMainChange = { branch: `autocraft/red-main-${"a".repeat(40)}`, change: "some" as const, main: { sha: "ccc3333", red: true } };
    const fixed = decide(pr({ row: rowRm, redMain, redMainChange, ci: { ...pr().ci, state: "red", failing: [{ id: "other::test" }], failingChecks: ["test"], noNewFailures: true } }));
    assert.ok(fixed.type === "merge");
  });

  test("an approved red-main PR with green CI merges only a change; with none it is closed once the default branch is green", () => {
    const redMain = [{ id: "suite::flaky" }];
    const rowRm = approved({ approved: { ...MIRA, via: "red-main" } });
    const branch = `autocraft/red-main-${"a".repeat(40)}`;
    const green = { sha: "bbb2222", red: false };
    const changed = decide(pr({ row: rowRm, redMain, redMainChange: { branch, change: "some", main: green } }));
    assert.ok(changed.type === "merge");
    const empty = decide(pr({ row: rowRm, redMain, redMainChange: { branch, change: "none", main: green } }));
    assert.ok(empty.type === "wait" && empty.effects.some((e) => e.kind === "close-red-main-pr" && e.branch === branch));
    // Green CI with nothing on it while the default branch still counts as red: nothing merges, the default branch's CI decides.
    const stillRed = decide(pr({ row: rowRm, redMain, redMainChange: { branch, change: "none", main: { sha: "ccc3333", red: true } } }));
    assert.ok(stillRed.type === "wait" && stillRed.wait.ref === `main:${REPO}` && !stillRed.effects.length);
  });

  test("a PR that failed alone in a batch goes to its CI fix, and a re-approval keeps the full review", () => {
    const covered = { ...pr().review, finalCovered: true };
    const failing = [{ id: "test suite::adds", check: "test" }, { id: "test suite::subs", check: "test" }];
    const alone = { ...pr().merge, failedAlone: { batch: 8, commit: "ddd4444", summary: null, failing } };
    // Its own CI is green and stale: without the batch failure it would join the next batch.
    const stale = { ...pr().ci, fresh: false as const };
    const fix = decide(pr({ row: approved(), review: covered, ci: stale, merge: alone }));
    assert.ok(fix.type === "start-task" && fix.task.kind === "ci-fix", "a CI fix, never another batch");
    assert.deepEqual(fix.task.trigger.failingTests, ["test suite::adds", "test suite::subs"]);
    assert.deepEqual(fix.task.trigger.failingChecks, ["test"]);
    // Two tries failed at this head: one question, which stays while the batch failure holds.
    const tries = { "ci-fix": { head: "aaa1111", since: null, work: 2, infra: 0 } };
    const twice = decide(pr({ row: approved(), review: covered, ci: stale, merge: alone, tries }));
    assert.ok(twice.type === "ask" && twice.ask.kind === "failed-twice");
    const q: Question = { id: 6, item: { repo: REPO, number: 7 }, ...twice.ask, options: twice.ask.options ?? [], taskId: null, askedAt: NOW, inbox: ["mira"], state: "open" };
    const held = decide(pr({ row: approved(), review: covered, ci: stale, merge: alone, tries, question: q }));
    assert.ok(held.type === "done" && held.state === "asking");

    // The ci-fix finds the failure is not the PR's: the first such end at the head sets the batch aside (the queue tests it
    // again); one after a counted try does not, and the failed-twice question it leads to batches again on a yes.
    const facts = pr({ row: approved(), review: covered, ci: stale, merge: alone });
    const fixTask = task("ci-fix", { id: 50, state: "running", trigger: fix.type === "start-task" ? fix.task.trigger : {} });
    const notMine = { end: "outcome" as const, outcome: "nothing-to-do" as const, result: { summary: "flaky", notThePrs: true } };
    const ended = (f: PrFacts) => applyIntent(f.row, { item: f.item, at: NOW, kind: "run-ended", taskId: 50, runId: 1 }, { facts: f, task: fixTask, end: notMine });
    assert.equal(ended(facts).release?.batch, 8);
    assert.equal(ended({ ...facts, tries: { "ci-fix": { head: "aaa1111", since: null, work: 1, infra: 0 } } }).release, null);
    const yes = (commands: Question["recommendation"]) => applyIntent(facts.row, { item: facts.item, at: NOW, kind: "answer", by: MIRA, questionId: 6, text: "yes", commands },
      { facts: { ...facts, question: q }, causeTask: { ...fixTask, id: q.cause.kind === "failed-twice" ? q.cause.taskId : 0 } });
    assert.equal(yes([]).release?.batch, 8);
    assert.equal(yes([{ word: "hold" }]).release, null);

    // The approver lost write access: a yes approves again as `review and merge` when that was what they sent.
    const lost = decide(pr({ row: approved({ fullReview: true }), review: { ...covered, fullCovered: true }, merge: { ...pr().merge, approverCanWrite: false } }));
    assert.ok(lost.type === "ask" && lost.ask.kind === "cannot");
    assert.deepEqual(lost.ask.recommendation, [{ word: "merge", fullReview: true }]);
  });

  test("a PR that depends on another PR, through the stored links: waits, is repinned once, asks on a cycle, and goes on past failed reads", async () => {
    const { connectDb } = await import("./helpers/raw-db.ts");
    const { computeLinks } = await import("../src/deps/links.ts");
    const { failPrDeps, savePrDeps } = await import("../src/data/deps/index.ts");
    const { DEPS_GIVE_UP_FAILS } = await import("../src/deps/policy.ts");
    const { readDeps } = await import("../src/deps/reader.ts");
    const { loadFacts } = await import("../src/item/facts.ts");
    const { ensureItemRow, loadItemRow, writeItemRow } = await import("../src/data/item/index.ts");
    const { insertTask, moveTask } = await import("../src/data/task/index.ts");
    const db = await connectDb(":memory:");
    const H = "a".repeat(40), UP = "b".repeat(40), MAIN = "c".repeat(40), H2 = "d".repeat(40);
    await db.script(`INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1), ('lib', 1);
      INSERT INTO repos (name, owner, visibility, default_branch) VALUES ('app', 'acme', 'public', 'main'), ('lib', 'acme', 'public', 'main');
      INSERT INTO repo_deps (repo, upstream, sha, pins, read_at) VALUES ('app', 'lib', 'm1', '[]', '${NOW}'), ('lib', 'app', 'm2', '[]', '${NOW}');
      INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, committed_at, first_seen_at, state_changed_at, updated_at) VALUES ('lib', '${MAIN}', 'main', 'green', '[]', '[]', '${NOW}', '${NOW}', '${NOW}', '${NOW}');
      INSERT INTO items (repo, number, kind, state, head_oid, head_ref, head_repo, body) VALUES
        ('app', 5, 'pr', 'OPEN', '${H}', 'use-lib', 'acme/app', 'Bumps the lib.'),
        ('lib', 12, 'pr', 'OPEN', '${UP}', 'feature', 'acme/lib', ''),
        ('app', 8, 'pr', 'OPEN', '${"e".repeat(40)}', 'eight', 'acme/app', 'Depends on lib#30.'),
        ('lib', 30, 'pr', 'OPEN', '${"f".repeat(40)}', 'thirty', 'acme/lib', 'Needs app#8'),
        ('app', 9, 'pr', 'OPEN', '${"9".repeat(40)}', 'nine', 'acme/app', '');`);
    const start = async (repo: string, number: number) => {
      const item = { repo, number };
      await ensureItemRow(db, item, "pr", NOW);
      const r = (await loadItemRow(db, item))!;
      await writeItemRow(db, { ...r, state: "working", goal: "merge", approved: MIRA, started: MIRA }, r.version);
      return item;
    };
    const app5 = await start("app", 5), app8 = await start("app", 8), lib30 = await start("lib", 30), app9 = await start("app", 9);
    // What the mirror stores for a read of the head, and the links it finds from it (src/deps/links.ts).
    const readAt = async (item: { repo: string; number: number }, rev: string) => {
      const { loadItems } = await import("../src/data/mirror/index.ts");
      const head = (await loadItems(db, [item], "pr")).get(`${item.repo}#${item.number}`)!.head_oid!;
      const r = readDeps(new Map([["Cargo.toml", `[dependencies]\nlib-core = { git = "https://github.com/acme/lib", rev = "${rev}" }\n`]]));
      await savePrDeps(db, item, { head, ecosystems: r.ecosystems, pins: r.pins, readAt: NOW });
      await computeLinks(db, item, NOW);
    };
    const checked = { review: { headAccepted: true, fullCovered: false, finalCovered: true, reviewDone: false, lastReviewTaskId: null, recommendation: null } };
    // The rest of the facts are this file's; the relations come from the stored links.
    const linksOf = async (item: { repo: string; number: number }, at = NOW) => (await loadFacts(db, item, at))!.links;
    const decideAt = async (item: { repo: string; number: number }, head = "aaa1111") => decide(pr({ item, row: approved({ item }), ...checked, github: { ...pr().github, head }, links: await linksOf(item) }));

    await readAt(app5, UP);
    const open = await decideAt(app5);
    assert.ok(open.type === "wait" && open.wait.kind === "item" && open.wait.ref === "lib#12" && open.wait.detail.why === "upstream-pr", "it waits on the open upstream PR");
    assert.equal(decide(pr({ row: row({ goal: "review", started: MIRA }), links: await linksOf(app5) })).type, "start-task", "a review goal gets its review now");

    // The upstream merges: the link stays while the head pins it, and one autorepin starts.
    await db.script(`UPDATE items SET state = 'MERGED' WHERE repo = 'lib' AND number = 12`);
    const merged = await decideAt(app5);
    assert.ok(merged.type === "start-task" && merged.task.kind === "do" && merged.task.trigger.preset === "autorepin" && merged.task.requestedBy === null, "the merge starts an autorepin");
    const repin = await insertTask(db, { ...merged.task, item: app5 }, NOW);
    await moveTask(db, repin.id, ["queued"], { state: "done", outcome: "pushed", at: NOW });
    // A repin that left the pin as it was is not tried again; one that moved it to the merge commit drops the link.
    await db.script(`UPDATE items SET head_oid = '${H2}' WHERE repo = 'app' AND number = 5`);
    await readAt(app5, UP);
    assert.equal((await decideAt(app5, H2.slice(0, 7))).type, "merge", "no second repin at the new head");
    await db.script(`UPDATE items SET head_oid = '${"1".repeat(40)}' WHERE repo = 'app' AND number = 5`);
    await readAt(app5, MAIN);
    assert.deepEqual((await linksOf(app5))?.waitsOn, [], "a pin on the default branch head names no PR");

    // Two PRs whose texts depend on each other: the first by repo and number asks, the other waits, and an ignore ends it.
    await computeLinks(db, app8, NOW);
    await computeLinks(db, lib30, NOW);
    const cycle = await decideAt(app8);
    assert.ok(cycle.type === "ask" && cycle.ask.kind === "decision" && cycle.ask.cause.kind === "decision" && cycle.ask.cause.rule === "dependency-cycle", "a cycle asks for a decision");
    assert.deepEqual(cycle.ask.options?.[0]?.commands, [{ word: "ignore", target: "lib#30" }]);
    const other = await decideAt(lib30);
    assert.ok(other.type === "wait" && other.wait.ref === "app#8", "the other PR of the cycle waits on its link");
    const r8 = (await loadItemRow(db, app8))!;
    await writeItemRow(db, { ...r8, ignored: [{ item: lib30, head: "e".repeat(40) }] }, r8.version);
    assert.deepEqual((await linksOf(app8))?.waitsOn, [], "an ignored text link stays out");
    const after = await linksOf(lib30);
    assert.ok(after?.cycle === undefined && (await decideAt(lib30)).type === "wait", "the other side waits on an open PR without a cycle");

    // Failed manifest reads hold the merge, then let it go once the retry series ran out.
    for (let n = 1; n <= DEPS_GIVE_UP_FAILS; n++) {
      assert.equal((await linksOf(app9))?.depsUnread, true, `an unread head holds the merge after ${n - 1} failed reads`);
      await failPrDeps(db, app9, "9".repeat(40), "GitHub did not answer", NOW);
    }
    const gaveUp = await linksOf(app9);
    assert.ok(!gaveUp?.depsUnread && gaveUp?.depsGaveUp?.fails === DEPS_GIVE_UP_FAILS, "past the retry series it goes on");
  });

  test("a dependency in the text counts only right after its words, outside comments, code and quotes", async () => {
    const { bodyRefs } = await import("../src/deps/links.ts");
    const refs = (body: string) => bodyRefs(body, "app", ["app", "lib"]).map((k) => k.number);
    assert.deepEqual(refs("Needs acme/lib#13 and lib#14 first."), [13, 14]);
    assert.deepEqual(refs("<!-- depends on lib#1 -->\n> depends on lib#2\n```\ndepends on lib#3\n```\n`needs lib#4`\nThis depends heavily on lib#5.\nFixes #3"), []);
  });

  test("the upstream PR nobody started recommends review and merge to the dependants' people, not as a draft, and hides a private dependant's name", () => {
    const up = { repo: "acme/lib", number: 12 };
    const dependant = { repo: REPO, number: 7 };
    const links = { waitsOn: [], neededBy: [dependant], neededByPeople: ["mira"], depsUnread: false };
    const upstream = (r: ItemRow, o: Partial<PrFacts> = {}) => decide(pr({ item: up, row: row({ ...r, item: up }), links, ...o }));
    const asked = upstream(row());
    assert.ok(asked.type === "ask" && asked.ask.kind === "recommendation" && asked.ask.cause.kind === "recommendation" && !!asked.ask.cause.neededBy && asked.ask.text.includes("acme/widget#7"));
    assert.deepEqual(asked.ask.inbox, ["mira"], "the question reaches the dependants' starters and approvers");
    assert.notEqual(upstream(approved()).type, "ask");
    assert.notEqual(upstream(row(), { github: { ...pr().github, draft: true } }).type, "ask", "a draft is not asked");
    const hidden = decide(pr({ item: up, row: row({ item: up }), links: { ...links, hidden: [REPO] } }));
    assert.ok(hidden.type === "ask" && !hidden.ask.text.includes("widget"), "a private repo's PR is not named");
  });

  test("an autorepin waits while its pin is not ready, and the surge breaker pauses only outside authors' automatic work", () => {
    const upstream = { repo: "acme/craft-libs", number: 12 };
    const text = "acme/craft-libs#12";
    const repin = task("do", { requestedBy: MIRA, instruction: "craft-libs#12 via next", trigger: { preset: "autorepin", upstream, via: "next" }, scope: "push" });
    const live = { pushing: { task: repin, claimed: false }, readOnly: [] };
    const open = decide(pr({ live, ownRunners: { mira: ready }, repins: { [text]: { item: upstream, waits: "the upstream pull request is open" } } }));
    assert.ok(open.type === "wait" && open.wait.kind === "item" && open.wait.ref === "acme/craft-libs#12");
    // Merged but not on its via branch: only GitHub can say when that ends, so the wait names the branch for the poll.
    const via = decide(pr({ live, ownRunners: { mira: ready }, repins: { [text]: { item: upstream, waits: "merged but not on next yet", on: "github", via: "next" } } }));
    assert.ok(via.type === "wait" && via.wait.kind === "github" && via.wait.detail.what === "upstream" && via.wait.detail.branch === "next");
    const runs = decide(pr({ live, ownRunners: { mira: ready }, repins: { [text]: { item: upstream, waits: null } } }));
    assert.ok(runs.type === "wait" && runs.wait.kind === "runner", "once the pin is ready only a runner holds it");

    const AUTO = { login: "automatic merge rule", at: NOW, via: "auto" as const };
    const surge = (r: ItemRow, outside: boolean) => pausesOf({ row: r, repo: REPO, repoOn: true, pipelineOn: true, outside, trips: new Set(["outside-surge"]), mergeLimit: null });
    assert.equal(surge(row({ goal: "merge", started: AUTO, approved: AUTO }), true).review?.by, "surge");
    assert.equal(surge(row({ goal: "merge", started: AUTO, approved: AUTO }), false).review, undefined, "a member's item goes on");
    assert.equal(surge(row({ goal: "merge", started: MIRA, approved: AUTO }), true).review, undefined, "work a person started is theirs");
  });

  test("no session environment is an infra wait on the workspace layer, not a pod wait", () => {
    const pods = podsOf([]);
    const n = decide(pr({ row: approved(), pods }));
    assert.ok(n.type === "start-task" && n.hold !== "harness" && n.hold.kind === "infra" && n.hold.ref === "workspace");
  });

  test("our push the mirror has not seen yet waits for the mirror, then goes on to CI and the merge without a delta review", () => {
    const [c0, c1] = ["c000000", "c111111"];
    const final = task("review", { id: 50, scope: "final", state: "done", outcome: "replied", headAtStart: c0, endedAt: NOW });
    const fix = task("fix", { id: 51, state: "done", outcome: "pushed", headAtStart: c0, pushedHead: c1, endedAt: NOW });
    const r = approved({ acceptedHead: c1 });
    const at = (head: string, ci: Partial<PrFacts["ci"]> = {}) => pr({
      row: r, review: reviewFacts(r, head, [final, fix], [{ from: c0, to: c1 }]),
      github: { ...pr().github, head }, ci: { ...pr().ci, head, ...ci },
    });

    const lagging = decide(at(c0));
    assert.ok(lagging.type === "wait" && lagging.wait.kind === "github" && lagging.wait.detail.what === "mirror", "no delta review of our own push");
    const requested = decide({ ...at(c0), row: { ...r, requests: [{ item: r.item, kind: "fix", scope: null, pushes: true, instruction: "tidy", trigger: {}, requestedBy: MIRA, headAtStart: c0 }] } });
    assert.ok(requested.type === "wait" && requested.wait.kind === "github", "a person's request does not start at the head under our push");

    const queued = task("fix", { id: 52, headAtStart: c0, requestedBy: MIRA });
    const seededUnder = decide({ ...at(c0), live: { pushing: { task: queued, claimed: false }, readOnly: [] } });
    assert.ok(seededUnder.type === "wait" && seededUnder.wait.kind === "github", "a queued task does not start at the head under our push");
    const running = decide({ ...at(c0), live: { pushing: { task: queued, claimed: true }, readOnly: [] } });
    assert.ok(running.type === "done" && running.state === "working", "running work goes on");
    const command = (commands: Command[]) => applyIntent(r, { item: r.item, at: NOW, kind: "command", by: MIRA, commands, text: "", head: c0 }, { facts: at(c0) });
    assert.equal(command([{ word: "merge", fullReview: false }]).row.acceptedHead, c1, "a command keeps our push as the accepted head");
    const asked = command([{ word: "do", instructions: "tidy", form: "push" }]).tasks;
    assert.ok(asked.length === 1 && asked[0]!.headAtStart === c1, "a command's task is seeded with our push");

    const pending = decide(at(c1, { state: "pending" }));
    assert.ok(pending.type === "wait" && pending.wait.kind === "ci");
    assert.equal(decide(at(c1)).type, "merge");
  });

  test("a branch forced back under our push is accepted at the old head and plans again what the push fixed", () => {
    const [c0, c1, c2] = ["c000000", "c111111", "c222222"];
    const edges = [{ from: c0, to: c1 }, { from: c1, to: c2 }];
    assert.deepEqual(pushesBetween(edges, c0, c2)?.sort(), [c1, c2]);
    assert.equal(pushesBetween(edges, c2, c0), null);
    const final = task("review", { id: 50, scope: "final", state: "done", outcome: "replied", headAtStart: c0, endedAt: NOW });
    const parts = [
      { n: 1, title: "a", source: "review" as const, blocking: false, state: "fixed" as const, fixedAt: c2 },
      { n: 2, title: "b", source: "review" as const, blocking: false, state: "fixed" as const, fixedAt: "c999999" },
    ];
    const r = approved({ acceptedHead: c2, parts });
    const back = pr({ row: r, review: reviewFacts(r, c0, [final], edges), github: { ...pr().github, head: c0 }, ci: { ...pr().ci, head: c0 } });
    assert.ok(decide(back).type === "wait", "before the event the mirror lag reads as a wait");

    const moved = applyIntent(r, { item: r.item, at: NOW, kind: "head-moved", head: c0, own: false, pusher: "lee" }, { facts: back, dropped: pushesBetween(edges, c0, c2) });
    assert.equal(moved.row.acceptedHead, c0);
    assert.deepEqual(moved.row.parts.map((p) => p.state), ["planned", "fixed"], "only the dropped push's part is planned again");
    const after = pr({ ...back, row: moved.row, review: reviewFacts(moved.row, c0, [final], edges) });
    const n = decide(after);
    assert.ok(!(n.type === "wait" && n.wait.kind === "github"), "no mirror wait once the branch went back");
    assert.ok(n.type === "start-task" && n.task.kind === "fix", "the dropped fix is made again");
  });

  test("a mirror read after our push that still shows the head under it is the author's move: a delta review, and commands run", () => {
    const [h, a] = ["c000000", "c111111"];
    const fix = task("fix", { id: 51, state: "done", outcome: "pushed", headAtStart: h, pushedHead: a, endedAt: "2026-11-29T09:30:00.000Z" });
    const r = approved({ acceptedHead: a });
    const edges = [{ from: h, to: a, landedAt: "2026-11-29T09:29:00.000Z" }];
    const at = (readAt: string, over: Partial<ItemRow> = {}) => pr({ row: { ...r, ...over }, review: reviewFacts({ ...r, ...over }, h, [fix], edges, readAt), github: { ...pr().github, head: h } });

    const before = decide(at("2026-11-29T09:28:00.000Z"));
    assert.ok(before.type === "wait" && before.wait.kind === "github" && before.wait.detail.what === "mirror", "a read from before the push proves nothing");
    const undone = decide(at("2026-11-29T09:31:00.000Z"));
    assert.ok(undone.type === "start-task" && undone.task.kind === "review" && undone.task.scope === "delta" && undone.task.trigger.from === a);
    assert.match(undone.why, /removed AutoCraft's push/);
    const asked = decide(at("2026-11-29T09:31:00.000Z", { requests: [{ item: r.item, kind: "fix", scope: null, pushes: true, instruction: "tidy", trigger: {}, requestedBy: MIRA, headAtStart: h }] }));
    assert.ok(asked.type === "start-task" && asked.task.kind === "fix", "a person's command is no longer held by the mirror wait");
  });

  test("goal merge asks for the base before any model call, and a full pod pool is a pod wait", () => {
    const base = decide(pr({ row: approved(), github: { ...pr().github, base: "staging-base" } }));
    assert.ok(base.type === "ask" && base.ask.kind === "cannot" && base.ask.cause.kind === "cannot" && base.ask.cause.rule === "base-not-default");
    const later = decide(pr({ row: approved(), review: { ...pr().review, headAccepted: false }, github: { ...pr().github, base: "staging-base" } }));
    assert.ok(later.type === "ask" && later.ask.kind === "cannot", "no delta review of later commits first");

    const env = { id: "k", kind: "kubernetes", enabled: true, confidential: false, health: null, settings: { workspaceSlots: 2 } } as unknown as EnvRecord;
    const full = decide(pr({ row: approved(), pods: podsOf([env], { active: 2 }) }));
    assert.ok(full.type === "start-task" && full.hold !== "harness" && full.hold.kind === "pod");
    const held = podsOf([env], { active: 2, holds: true });
    const review = decide(pr({ row: approved(), pods: held }));
    assert.ok(review.type === "start-task" && review.task.kind === "review" && review.hold !== "harness" && review.hold.kind === "pod", "a review never takes the pushing session's workspace");
    const fix = { item: pr().item, kind: "fix" as const, scope: null, pushes: true, instruction: "tidy", trigger: {}, requestedBy: MIRA, headAtStart: "aaa1111" };
    const holds = decide(pr({ row: approved({ requests: [fix] }), pods: held }));
    assert.ok(holds.type === "start-task" && holds.task.pushes && holds.hold !== "harness" && holds.hold.kind === "runner", "its own ready workspace is reused");
  });

  test("a rule-approved PR whose later head is sensitive goes to a write-maintainer before any model call or merge", () => {
    const rule = { login: AUTO_RULE, at: NOW, via: "auto" as const };
    const ruled = (over: Partial<PrFacts> = {}) => pr({ row: approved({ approved: rule, started: rule }), review: { ...pr().review, finalCovered: true }, ...over });
    // The head the rule took up merges.
    const clean = decide(ruled({ sensitive: [] }));
    assert.ok(clean.type === "merge" && clean.mode === "direct");

    // The author pushed a README change: a decision question names it, and nothing reviews or merges meanwhile.
    const later = { github: { ...pr().github, head: "ccc3333" }, ci: { ...pr().ci, head: "ccc3333" }, review: { ...pr().review, headAccepted: false } };
    const asks = decide(ruled({ ...later, sensitive: ["changes the README"] }));
    assert.ok(asks.type === "ask" && asks.ask.kind === "decision" && asks.ask.cause.head === "ccc3333");
    assert.match(asks.ask.text, /changes the README/);
    assert.deepEqual(asks.ask.recommendation, [{ word: "merge", fullReview: false }]);
    assert.ok(asks.ask.options?.some((o) => o.commands.some((c) => c.word === "release")));
    const question = { id: 3, item: pr().item, kind: "decision", text: asks.ask.text, recommendation: asks.ask.recommendation, options: [], cause: asks.ask.cause, taskId: null, askedAt: NOW, inbox: [], state: "open" } as Question;
    const asking = decide(ruled({ ...later, sensitive: ["changes the README"], question }));
    assert.ok(asking.type === "done" && asking.state === "asking");

    // A head GitHub could not be read for waits on GitHub; it never merges unread.
    const unread = decide(ruled({ ...later, sensitive: "unread" }));
    assert.ok(unread.type === "wait" && unread.wait.kind === "github");
  });

  test("re-running next() on its own wait changes nothing", () => {
    const f = pr({ row: approved(), review: { ...pr().review, finalCovered: true }, ci: { ...pr().ci, state: "pending" } });
    const first = decide(f);
    assert.ok(first.type === "wait");
    const later = decide({ ...f, now: "2026-11-29T11:00:00.000Z", row: { ...f.row, state: "waiting", wait: first.wait } });
    assert.deepEqual(later, first);
  });
});

describe("next() on an issue", () => {
  test("walks review, implement, the implementation PR and its end", () => {
    const idle = decide(issue());
    assert.ok(idle.type === "done" && idle.state === "idle");
    const review = decide(issue({ row: { ...issue().row, goal: "review", started: MIRA } }));
    assert.ok(review.type === "start-task" && review.task.kind === "review" && review.task.scope === "issue");
    const recommend = decide(issue({ row: { ...issue().row, goal: "review", started: MIRA }, reviewDone: true }));
    assert.ok(recommend.type === "ask" && recommend.ask.kind === "recommendation");

    const goal = { ...issue().row, goal: "implement" as const, started: MIRA, approved: MIRA };
    const implement = decide(issue({ row: goal }));
    assert.ok(implement.type === "start-task" && implement.task.kind === "implement" && implement.task.pushes);
    const open = decide(issue({ row: goal, implementationPr: { number: 12, state: "open" } }));
    assert.ok(open.type === "wait" && open.wait.kind === "item" && open.wait.ref === `${REPO}#12`);
    const closedPr = decide(issue({ row: goal, implementationPr: { number: 12, state: "closed" } }));
    assert.ok(closedPr.type === "ask" && closedPr.ask.recommendation.some((c) => c.word === "implement"));
    const mergedPr = decide(issue({ row: goal, implementationPr: { number: 12, state: "merged" } }));
    assert.ok(mergedPr.type === "wait" && mergedPr.effects.some((e) => e.kind === "close"));
    // A close GitHub refused for good is not sent again: the issue waits on GitHub with the reason.
    const refused = decide({ ...issue({ row: goal, implementationPr: { number: 12, state: "merged" } }), closeRefused: { at: NOW, reason: "forbidden" } } as IssueFacts);
    assert.ok(refused.type === "wait" && refused.wait.kind === "github" && refused.effects.length === 0);
    const closed = decide(issue({ row: goal, github: { ...issue().github, state: "closed" } }));
    assert.ok(closed.type === "done" && closed.state === "closed");
  });
});

describe("next() is total", () => {
  test("every combination of the deciding facts gives one of the five variants", () => {
    const goals = [null, "review", "merge"] as const;
    const ciStates = ["pending", "unreported", "green", "red"] as const;
    let n = 0;
    for (const goal of goals) for (const ci of ciStates) for (let bits = 0; bits < 1 << 9; bits++) {
      const on = (i: number) => (bits & (1 << i)) !== 0;
      const f = pr({
        row: row({ goal, approved: goal === "merge" ? MIRA : null, fullReview: on(0), parts: on(1) ? [{ n: 1, title: "x", source: "review", blocking: true, state: "planned" }] : [] }),
        review: { headAccepted: !on(2), fullCovered: on(3), finalCovered: on(3), reviewDone: on(4), lastReviewTaskId: 1, recommendation: null },
        ci: { ...pr().ci, state: ci, transient: on(5), failingRunIds: ["r"], noNewFailures: on(6) ? "unknown" : on(7), fresh: on(8) ? "unknown" : false },
        merge: { ...pr().merge, mergeable: on(5) ? "conflicting" : "mergeable", approverToken: !on(7) },
        pods: { workspace: !on(6), build: true },
        redMain: on(4) && on(1) ? [{ id: "t" }] : null,
      });
      decide(f);
      decide(issue({ row: { ...issue().row, goal: goal === "merge" ? "implement" : goal }, reviewDone: on(4), implementationPr: on(1) ? { number: 3, state: on(2) ? "closed" : on(3) ? "merged" : "open" } : null }));
      n++;
    }
    assert.ok(n > 1000);
  });
});
