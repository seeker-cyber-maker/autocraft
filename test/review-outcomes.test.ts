// What a review's outcome leads to: finding classes, the post-merge pause, a change of any size, and the PR only its author
// can finish.
import { test } from "node:test";
import assert from "node:assert/strict";
import { findingsOf } from "../src/task/kinds/review.ts";
import { reviewBeforeRun, type ReviewContextDeps } from "../src/task/review/context.ts";
import { reviewPrompt } from "../src/task/review/prompts.ts";
import { PR_DIFF_PATH } from "../src/task/workspace.ts";
import { liftMergeBreakers, pausingFindings, tripForPostMerge } from "../src/item/merge-breaker.ts";
import { classifyPostMerge, type BlockingJudge, type Reading } from "../src/task/review/classify.ts";
import type { BlockingRead } from "../src/task/review/blocking-ask.ts";
import { loadFacts, type FactsDeps } from "../src/item/facts.ts";
import { postMergeEffects } from "../src/effects/followups.ts";
import { ensureItemRow } from "../src/data/item/index.ts";
import { endRun, insertRun, insertTask, moveTask, triesAt } from "../src/data/task/index.ts";
import { insertEffects, settleEffect } from "../src/data/effects/index.ts";
import { loadOwners } from "../src/owners.ts";
import { testDatabase } from "./test-db.ts";
import { causeHolds, next, queuedHold, UNCOVERED_REASON } from "../src/item/next.ts";
import { applyIntent } from "../src/item/reduce.ts";
import { waitLine } from "../src/item/line.ts";
import { AUTO_RULE, type ItemEvent, type ItemRow, type PrFacts, type Question } from "../src/item/contract.ts";
import type { FindingClass, RunEnd, SessionInput, Task, TaskResult } from "../src/task/contract.ts";
import type { Db } from "../src/db/index.ts";

const NOW = "2026-11-29T10:00:00.000Z";
const REPO = "acme/widget";
const MIRA = { login: "mira", at: "2026-11-29T09:00:00.000Z", via: "github" as const };
const HEAD = "aaa1111aaa1111aaa1111aaa1111aaa1111aaa11";
const LATER = "bbb2222bbb2222bbb2222bbb2222bbb2222bbb22";

function row(over: Partial<ItemRow> = {}): ItemRow {
  return {
    item: { repo: REPO, number: 7 }, kind: "pr", state: "idle", goal: null, fullReview: false, started: null, approved: null,
    acceptedHead: HEAD, seenHead: null, weight: 5, parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null,
    mergeRefused: null, triesSince: null, wait: null, parked: null, prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 1, updatedAt: NOW, ...over,
  };
}

const ready = { first: "mira", ready: true };
function pr(over: Partial<PrFacts> = {}): PrFacts {
  return {
    kind: "pr", item: { repo: REPO, number: 7 }, row: row(), now: NOW, question: null, live: { pushing: null, readOnly: [] },
    tries: {}, runner: { review: ready, fix: ready, "ci-fix": ready, conflict: ready, implement: ready }, ownRunners: {}, repins: {},
    pods: { workspace: true, build: true }, paused: {}, infra: {},
    github: { state: "open", draft: false, head: HEAD, base: "main", defaultBranch: "main", defaultHead: null, author: "lee", authorActiveAt: null, fork: false, maintainerCanModify: true },
    landing: { to: "branch", why: null, resolution: null },
    redMain: null,
    ci: { head: HEAD, state: "green", total: 4, running: 0, failing: [], failingChecks: [], failingRunIds: [], transient: false, rerunsAtHead: 0, noNewFailures: true, forkRunsAwaiting: false, forkApprovalRefused: null, touchesWorkflows: false },
    review: { headAccepted: true, fullCovered: true, finalCovered: true, reviewDone: true, lastReviewTaskId: 12, recommendation: null },
    merge: { batch: null, place: null, mergeable: "mergeable", inFlight: null, refused: null, approverCanWrite: true, humanRule: null, ejected: null },
    ...over,
  };
}

function task(over: Partial<Task> = {}): Task {
  return {
    id: 41, item: { repo: REPO, number: 7 }, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null,
    headAtStart: LATER, state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null,
    sessionId: null, createdAt: NOW, endedAt: null, ...over,
  };
}

const fileDiff = (path: string, body: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-x\n+${body}\n`;
const small = fileDiff("src/lib.rs", "fn fixed() {}");
const huge = fileDiff("src/lib.rs", "x".repeat(200_000));
const deps = (o: Partial<ReviewContextDeps>): ReviewContextDeps => ({
  baseRef: async () => "main",
  merged: async () => ({ ok: true, sha: null, text: small }),
  prDiff: async () => ({ ok: true, text: small }),
  ownDiffs: async () => ({ ok: true, before: small, after: small + fileDiff("src/more.rs", "fn more() {}") }),
  upstreams: async () => [],
  ...o,
});

test("a finding's class says whether it blocks and whether it pauses merges after the merge", () => {
  const f = findingsOf([
    { title: "Token logged", detail: "d", class: "security", why: "the token is printed" },
    { title: "Drops rows", detail: "d", class: "data-loss" },
    { title: "Old menu breaks", detail: "d", class: "regression" },
    { title: "Rename later", detail: "d", class: null, blocking: true },
    { title: "Unclassed", detail: "d", blocking: true },
    { title: "Loose words", detail: "d", class: "Data Loss" },
    { title: "Post words", detail: "d", class: "not what the PR says" },
    { title: "Unknown class", detail: "d", class: "style", blocking: false },
  ]);
  assert.deepEqual(f.map((x) => x.blocking), [true, true, true, false, true, true, true, true]);
  assert.equal(f[0]!.class, "security");
  assert.equal(f[4]!.class, undefined, "a blocking finding without a valid class stays unclassed");
  assert.deepEqual([f[5]!.class, f[6]!.class, f[7]!.class], ["data-loss", "off-purpose", undefined], "class words are read loosely; an unknown one blocks unclassed");
  // Security, data loss and unclassed pause the repo's merges; a regression is fixed while merges go on.
  assert.deepEqual(pausingFindings(f).map((p) => p.f.title), ["Token logged", "Drops rows", "Unclassed", "Loose words", "Unknown class"]);
});

test("a blocking finding no reader could read pauses nothing; one both read and could not class pauses", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const end: RunEnd = { end: "outcome", outcome: "replied", result: { summary: "s", findings: [{ title: "Odd", detail: "d", blocking: true }] } };
  const pm = task({ scope: "post-merge" });
  const judge = (jev: Reading<FindingClass | null>, haiku: Reading<BlockingRead>): BlockingJudge => ({ jev: async () => jev, haiku: async () => haiku });
  const findings = async (j: BlockingJudge) => { const r = await classifyPostMerge(db, pm, end, j); return r.end === "outcome" ? r.result?.findings ?? [] : []; };
  assert.equal(pausingFindings(await findings(judge("unread", "unread"))).length, 0, "an outage files a plain follow-up");
  assert.equal(pausingFindings(await findings(judge("unsure", "unread"))).length, 0, "no runner took the call");
  assert.equal(pausingFindings(await findings({ jev: async () => "unsure", haiku: async () => { throw new Error("runner lost"); } })).length, 0);
  assert.equal(pausingFindings(await findings(judge("unsure", "unsure"))).length, 1, "both read it and could not class it");
  assert.equal((await findings(judge("security", "unread")))[0]!.class, "security");
  await t.close();
});

test("a paused repo still merges what ends the pause, and the pause lifts once the follow-up's fix merged", async () => {
  loadOwners(() => ({ rows: [{ name: "demo", owner: "acme" }], home: "acme" }));
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const at = "2026-11-29T08:00:00.000Z";
  await db.prepare("INSERT INTO tracked_repos (name, added_by, added_at, pipeline) VALUES ('demo', 'op', ?, 1)").run(at);
  await db.prepare("INSERT INTO repos (name, owner, default_branch) VALUES ('demo', 'acme', 'main')").run();
  const items = [
    [7, "pr", "MERGED", "Use the new API", "", "[]"], [20, "issue", "OPEN", "Token printed in the log", "", "[]"],
    [30, "pr", "OPEN", "Stop printing the token", "Fixes #20", "[20]"], [31, "pr", "OPEN", "Add a menu", "", "[]"],
    [32, "pr", "OPEN", "Revert \"Use the new API\"", "This reverts #7.", "[]"],
  ] as const;
  for (const [n, kind, state, title, body, closing] of items) {
    await db.prepare("INSERT INTO items (repo, number, kind, state, head_oid, author, title, body, closing_issues) VALUES ('demo', ?, ?, ?, ?, 'lee', ?, ?, ?)").run(n, kind, state, kind === "pr" ? HEAD : null, title, body, closing);
    await ensureItemRow(db, { repo: "demo", number: n }, kind, at);
  }
  const merged = { repo: "demo", number: 7 };
  const result: TaskResult = { summary: "s", findings: [{ title: "Token printed in the log", detail: "d", blocking: true, class: "security" }] };
  const review = await insertTask(db, { item: merged, kind: "review", scope: "post-merge", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, at);
  await moveTask(db, review.id, ["queued"], { state: "done", at, outcome: "replied", result });
  const effects = await postMergeEffects(db, merged, review.id, result);
  const [id] = await insertEffects(db, effects, at);
  await tripForPostMerge(db, merged, review.id, result, at, new Set(effects.map((e) => e.key!)));
  const deps: Partial<FactsDeps> = {
    layerHealthy: async () => true,
    ownDiffs: async () => ({ ok: false, error: "no git in this test" }), readHead: async () => { throw new Error("no CI logs in this test"); },
  };
  const pausedMerge = async (n: number) => (await loadFacts(db, { repo: "demo", number: n }, NOW, deps))!.paused.merge?.ref ?? null;
  assert.ok(await pausedMerge(31), "another merge of the repo is paused");
  assert.ok(await pausedMerge(30), "the follow-up issue is not filed yet");
  assert.equal(await pausedMerge(32), null, "the revert of the paused PR may merge");
  await settleEffect(db, id!, { state: "done", tries: 1, doneAt: at, result: { number: 20 } });
  assert.equal(await pausedMerge(30), null, "the PR that closes the follow-up issue may merge");
  assert.equal(await pausedMerge(20), null, "so may the follow-up issue's own implementation");
  assert.ok(await pausedMerge(31));
  assert.deepEqual(await liftMergeBreakers(db, ["demo"]), [], "the follow-up is still open");
  await db.prepare("UPDATE items SET state = 'MERGED' WHERE repo = 'demo' AND number = 30").run();
  await db.prepare("UPDATE items SET state = 'CLOSED', state_reason = 'COMPLETED' WHERE repo = 'demo' AND number = 20").run();
  assert.deepEqual(await liftMergeBreakers(db, ["demo"]), ["merge:demo"]);
  assert.equal(await pausedMerge(31), null, "merges go on once the fix merged");
  await t.close();
});

test("a change of any size is reviewed: a diff over one read runs the review and its prompt indexes every changed file", async () => {
  const db = {} as Db;
  for (const scope of ["full", "final", "post-merge"] as const) assert.ok("task" in await reviewBeforeRun(db, task({ scope }), deps({})), `the ${scope} review runs`);
  const delta = task({ scope: "delta", trigger: { from: HEAD } });
  assert.ok("task" in await reviewBeforeRun(db, delta, deps({ ownDiffs: async () => ({ ok: true, before: small, after: small + huge }) })), "a large delta runs");
  assert.ok("task" in await reviewBeforeRun(db, delta, deps({ ownDiffs: async () => ({ ok: false, error: "commit gone" }) })), "commits that cannot be separated are judged in the whole diff");

  const lines = (n: number) => Array.from({ length: n }, (_, i) => `let value_${i} = compute(${i}); // ${"y".repeat(30)}`).join("\n+");
  const big = fileDiff("src/small.rs", "fn tiny() {}") + fileDiff("src/engine.rs", lines(3000)) + fileDiff("tests/engine_test.rs", lines(20)) + fileDiff("Cargo.lock", lines(5));
  const input = (diff: string): SessionInput => ({
    task: task(), item: { title: "Rewrite the engine", body: "", comments: [] }, diff, ciLogs: [], instruction: "", parts: [], ownerStatements: [], earlier: null, context: null,
  });
  const prompt = reviewPrompt("full", input(big), null);
  const at = (s: string) => prompt.indexOf(s);
  assert.ok(at("## A large change") > 0 && at(PR_DIFF_PATH) > 0);
  assert.ok(at("- src/engine.rs (+3000 -1)") > 0, "each file with its lines added and removed");
  assert.ok(at("- src/engine.rs") < at("- tests/engine_test.rs (+20 -1; test)") && at("- tests/engine_test.rs") < at("- Cargo.lock (+5 -1; skim)")
    && at("- Cargo.lock") < at("- src/small.rs (+1 -1)"), "most changed first, tests and files to skim marked");
  assert.equal(reviewPrompt("full", input(small), null).indexOf("## A large change"), -1, "a diff one read holds gets no index");
  const bigTests = fileDiff("src/small.rs", "fn tiny() {}") + fileDiff("tests/engine_test.rs", lines(3000));
  assert.ok(reviewPrompt("full", input(bigTests), null).indexOf("## A large change") > 0, "large tests beside small code count toward the read");
});

test("a review that finds the PR incomplete asks its author at once and waits for their push", () => {
  const rec = { text: "Wire the new panel into the settings page.", commands: [{ word: "ask-author" as const, words: "Please wire the panel into settings." }] };
  const started = row({ goal: "review", started: MIRA });
  const f = pr({ row: started, review: { ...pr().review, recommendation: rec } });
  const n = next(f);
  assert.equal(n.type, "wait");
  if (n.type !== "wait") return;
  assert.equal(n.wait.kind, "author");
  const ask = n.effects.find((e) => e.kind === "ask-author");
  assert.ok(ask && ask.kind === "ask-author" && ask.author === "lee" && ask.body.includes("wire the panel"));
  // The same facts send the same effect key: asking again adds nothing.
  const again = next({ ...f, row: { ...started, wait: n.wait, state: "waiting" } });
  assert.ok(again.type === "wait" && again.effects[0]?.key === ask.key);

  // A reply from the author after the ask brings the recommendation to the maintainers.
  const replied = next({ ...f, row: { ...started, wait: n.wait, state: "waiting" }, github: { ...f.github, authorActiveAt: "2026-11-29T11:00:00.000Z" } });
  assert.equal(replied.type, "ask");
  // A review the automatic rule started, a bot's PR, or a recommendation with more than the ask comes to the maintainers.
  assert.equal(next({ ...f, row: row({ goal: "review", started: { ...MIRA, login: AUTO_RULE } }) }).type, "ask");
  assert.equal(next({ ...f, github: { ...f.github, author: "dependabot[bot]" } }).type, "ask");
  assert.equal(next({ ...f, review: { ...f.review, recommendation: { ...rec, commands: [...rec.commands, { word: "close" as const }] } } }).type, "ask");
});

test("a diff neither GitHub nor git gives backs off with its reason named, and the third failure at one head asks a person", async () => {
  const error = "GitHub does not serve the diff (the diff is over GitHub's size limit); git: commit 1a2b3c4 could not be fetched";
  const before = await reviewBeforeRun({} as Db, task(), deps({ prDiff: async () => ({ ok: false, tooLarge: false, error }) }));
  assert.ok("end" in before && before.end.end === "unread", "the review ends before its seed, with no pod");
  // An issue's review has no pull request diff: GitHub's 404 for one does not end it.
  assert.ok("task" in await reviewBeforeRun({} as Db, task({ scope: "issue" }), deps({ prDiff: async () => ({ ok: false, tooLarge: false, error: "gh: Not Found (HTTP 404)" }) })), "an issue review runs");
  if (!("end" in before) || before.end.end !== "unread") return;
  const end = before.end;

  // The end is kept as no work try and no layer's failure, with its reason.
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const item = { repo: REPO, number: 7 };
  const review = await insertTask(db, { item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: LATER }, NOW);
  const run = await insertRun(db, { taskId: review.id, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: NOW });
  await endRun(db, run.id, end, { at: NOW });
  const tries = (await triesAt(db, item, LATER, null)).review!;
  assert.ok((tries.unread ?? 0) > 0 && tries.infra === 0 && tries.work === 0 && tries.lastUnread === error);
  await t.close();

  const ended = (unread: number) => applyIntent(row(), { item, at: NOW, kind: "run-ended", taskId: review.id, runId: run.id } as ItemEvent,
    { facts: { ...pr(), tries: { review: { ...tries, unread } } }, task: { ...review, state: "running" }, end });
  const first = ended(0);
  const requeued = first.moves.find((m) => m.id === review.id)?.patch;
  assert.ok(requeued?.state === "queued" && requeued.notBefore && requeued.notBefore > NOW && !first.asks.length, "the review is tried again after a backoff");
  const hold = queuedHold({ ...review, notBefore: requeued.notBefore }, { ...pr(), tries: { review: tries } });
  assert.ok(hold !== "harness" && hold.kind === "backoff" && waitLine(hold).includes("could not be read") && waitLine(hold).includes("1a2b3c4"), "the wait names the diff and why");

  const third = ended(2);
  const ask = third.asks[0];
  assert.ok(ask?.kind === "cannot" && ask.cause.kind === "cannot" && ask.cause.rule === "diff-unread" && ask.text.includes(error), "the third failure asks a person, naming the reason");
  assert.equal(third.moves.find((m) => m.id === review.id)?.patch.state, "done");
});

test("changed files a review did not read keep a head off the automatic rule until a later review reads them all; a person's approval merges", () => {
  const ruled = row({ goal: "merge", started: { ...MIRA, login: AUTO_RULE, via: "auto" as const }, approved: { ...MIRA, login: AUTO_RULE, via: "auto" as const } });
  const uncovered = { taskId: 12, files: ["src/engine/huge.rs", "src/engine/other.rs"] };
  const f = pr({ row: ruled, sensitive: [], review: { ...pr().review, uncovered } });
  const n = next(f);
  assert.ok(n.type === "ask" && n.ask.text.includes(UNCOVERED_REASON) && n.ask.text.includes("src/engine/huge.rs"), "the rule does not take the head");
  if (n.type !== "ask") return;
  const question = { id: 1, item: f.item, kind: n.ask.kind, text: n.ask.text, recommendation: n.ask.recommendation, options: n.ask.options ?? [], cause: n.ask.cause, state: "open", askedAt: NOW } as Question;
  assert.ok(causeHolds(question, f), "the question stands while that review is the newest");
  assert.ok(!causeHolds(question, { ...f, review: { ...f.review, lastReviewTaskId: 13, uncovered: undefined } }), "a later review that read every file ends it");
  assert.notEqual(next({ ...f, review: { ...f.review, uncovered: undefined } }).type, "ask", "with every file read the rule goes on");

  const approved = row({ goal: "merge", started: MIRA, approved: MIRA });
  assert.deepEqual(next(pr({ row: approved, review: { ...pr().review, uncovered } })), next(pr({ row: approved })), "a person's approval merges as if every file was read");
});
