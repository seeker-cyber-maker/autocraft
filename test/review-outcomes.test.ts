// What a review's outcome leads to: finding classes, the post-merge pause, a change too large to review, and the PR only its
// author can finish.
import { test } from "node:test";
import assert from "node:assert/strict";
import { findingsOf } from "../src/task/kinds/review.ts";
import { reviewBeforeRun, type ReviewContextDeps } from "../src/task/review/context.ts";
import { liftMergeBreakers, pausingFindings, tripForPostMerge } from "../src/item/merge-breaker.ts";
import { classifyPostMerge, type BlockingJudge, type Reading } from "../src/task/review/classify.ts";
import type { BlockingRead } from "../src/task/review/blocking-ask.ts";
import { loadFacts, type FactsDeps } from "../src/item/facts.ts";
import { postMergeEffects } from "../src/effects/followups.ts";
import { ensureItemRow } from "../src/data/item/index.ts";
import { insertTask, moveTask } from "../src/data/task/index.ts";
import { insertEffects, settleEffect } from "../src/data/effects/index.ts";
import { loadOwners } from "../src/owners.ts";
import { testDatabase } from "./test-db.ts";
import { causeHolds, next } from "../src/item/next.ts";
import { AUTO_RULE, type ItemRow, type PrFacts, type Question } from "../src/item/contract.ts";
import type { FindingClass, RunEnd, Task, TaskResult } from "../src/task/contract.ts";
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
    mergeRefused: null, triesSince: null, wait: null, parked: null, prNumber: null, redMain: null, ignored: [], version: 1, updatedAt: NOW, ...over,
  };
}

const ready = { first: "mira", ready: true };
function pr(over: Partial<PrFacts> = {}): PrFacts {
  return {
    kind: "pr", item: { repo: REPO, number: 7 }, row: row(), now: NOW, question: null, live: { pushing: null, readOnly: [] },
    tries: {}, runner: { review: ready, fix: ready, "ci-fix": ready, conflict: ready, implement: ready }, ownRunners: {}, repins: {},
    pods: { workspace: true, build: true }, paused: {}, infra: {},
    github: { state: "open", draft: false, head: HEAD, base: "main", defaultBranch: "main", author: "lee", authorActiveAt: null, fork: false, maintainerCanModify: true },
    landing: { to: "branch", why: null, resolution: null },
    redMain: null,
    ci: { head: HEAD, state: "green", total: 4, running: 0, failing: [], failingChecks: [], failingRunIds: [], transient: false, rerunsAtHead: 0, noNewFailures: true, fresh: true, forkRunsAwaiting: false, forkApprovalRefused: null, touchesWorkflows: false },
    review: { headAccepted: true, fullCovered: true, finalCovered: true, reviewDone: true, lastReviewTaskId: 12, recommendation: null },
    merge: { batch: null, behind: null, mergeable: "mergeable", inFlight: null, refused: null, approverCanWrite: true, approverToken: true, humanRule: null, failedAlone: null },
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
    freshness: async () => ({ unknown: "no git in this test" }), layerHealthy: async () => true,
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

test("a change too large to review automatically asks a person; commits that cannot be separated are judged in the whole diff", async () => {
  const db = {} as Db;
  const tooLarge = async (t: Task, d: ReviewContextDeps) => {
    const r = await reviewBeforeRun(db, t, d);
    return "end" in r && r.end.end === "outcome" && r.end.outcome === "failed" && r.end.cannot?.rule === "too-large";
  };
  // A full review: GitHub does not serve the diff, or its code is over the cap.
  assert.ok(await tooLarge(task(), deps({ prDiff: async () => ({ ok: false, tooLarge: true, error: "HTTP 406" }) })));
  assert.ok(await tooLarge(task({ scope: "final" }), deps({ prDiff: async () => ({ ok: true, text: huge }) })));
  // A read GitHub failed for another reason is not a size question: the session's own read fails on its layer.
  assert.ok("task" in await reviewBeforeRun(db, task(), deps({ prDiff: async () => ({ ok: false, tooLarge: false, error: "HTTP 502" }) })));

  const delta = task({ scope: "delta", trigger: { from: HEAD } });
  assert.ok("task" in await reviewBeforeRun(db, delta, deps({})), "a separable delta that fits runs");
  assert.ok(await tooLarge(delta, deps({ ownDiffs: async () => ({ ok: true, before: small, after: small + huge }) })), "a delta over the cap asks");
  // Own diffs neither git nor GitHub can give: the review runs on the whole diff while it fits, and asks once it does not.
  const unread: Partial<ReviewContextDeps> = { ownDiffs: async () => ({ ok: false, error: "commit gone" }) };
  assert.ok("task" in await reviewBeforeRun(db, delta, deps(unread)));
  assert.ok(await tooLarge(delta, deps({ ...unread, prDiff: async () => ({ ok: true, text: huge }) })));

  // After the merge there is no one to ask: the review ends, saying it did not review.
  const pm = await reviewBeforeRun(db, task({ scope: "post-merge" }), deps({ merged: async () => ({ ok: false, tooLarge: true, error: "HTTP 406" }) }));
  assert.ok("end" in pm && pm.end.end === "outcome" && pm.end.outcome === "replied" && !pm.end.result.findings);

  // The question holds at its head and is gone once someone else pushes.
  const q: Question = { id: 1, item: { repo: REPO, number: 7 }, kind: "cannot", text: "t", recommendation: [], options: [], cause: { kind: "cannot", head: HEAD, rule: "too-large", taskId: 41 }, state: "open", taskId: 41, askedAt: NOW, inbox: [] } as Question;
  assert.ok(causeHolds(q, pr()));
  assert.ok(!causeHolds(q, pr({ github: { ...pr().github, head: LATER }, review: { ...pr().review, headAccepted: false } })));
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
