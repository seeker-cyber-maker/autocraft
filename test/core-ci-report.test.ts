// CI that never reports, and a repo with no CI (design 5.1, Q5). A head with no check waits `ci` until its report bound, then
// restarts its workflow runs once, and after the next bound (or with no run to restart) asks the approver `cannot`, since only
// a person can start CI; a yes restarts the runs once more. The report timer brings the item back at the bound. In a repo with no CI, AutoCraft's build and test of the head is its check:
// nothing is green before it passed, a failure starts a ci-fix on its log, and the gate's build of AutoCraft's own push counts.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { causeHolds, next } from "../src/item/next.ts";
import { buildCheckOf, buildSummary } from "../src/item/facts.ts";
import { BUILD_CHECK_NAME, type CiFacts, type ItemRow, type Next, type PrFacts, type Question } from "../src/item/contract.ts";
import { BUILD_CHECK_STEP, loadStepTasks } from "../src/data/build/index.ts";
import { createTask } from "../src/build/tasks.ts";
import { waitsDue } from "../src/data/item/index.ts";
import type { EffectRow } from "../src/effects/contract.ts";
import type { MadePush } from "../src/data/control/types.ts";
import type { Task } from "../src/task/contract.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { SCRATCH } from "./scratch.ts";

const REPO = "widget";
const HEAD = "a".repeat(40);
const T0 = Date.parse("2026-11-29T10:00:00.000Z");
const at = (min: number): string => new Date(T0 + min * 60_000).toISOString();
const MIRA = { login: "mira", at: at(-60), via: "github" as const };

function row(over: Partial<ItemRow> = {}): ItemRow {
  return {
    item: { repo: REPO, number: 7 }, kind: "pr", state: "waiting", goal: "merge", fullReview: false, started: MIRA, approved: MIRA,
    acceptedHead: HEAD, seenHead: HEAD, weight: 5, parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null,
    mergeRefused: null, triesSince: null, wait: null, parked: null, prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 1, updatedAt: at(0), ...over,
  };
}

const ready = { first: "mira", ready: true };
const silentCi: CiFacts = {
  head: HEAD, state: "unreported", total: 0, running: 0, failing: [], failingChecks: [], failingRunIds: [], transient: false, rerunsAtHead: 0,
  noNewFailures: true, forkRunsAwaiting: false, forkApprovalRefused: null, touchesWorkflows: false, seenAt: at(0), medianMs: null, restart: null,
};

function pr(now: string, ci: Partial<CiFacts>, r: Partial<ItemRow> = {}): PrFacts {
  return {
    kind: "pr", item: { repo: REPO, number: 7 }, row: row(r), now, question: null, live: { pushing: null, readOnly: [] },
    tries: {}, runner: { review: ready, fix: ready, "ci-fix": ready, conflict: ready, implement: ready }, ownRunners: {}, repins: {},
    pods: { workspace: true, build: true }, paused: {}, infra: {},
    github: { state: "open", draft: false, head: HEAD, base: "main", defaultBranch: "main", defaultHead: null, author: "lee", authorActiveAt: null, fork: false, maintainerCanModify: true },
    landing: { to: "branch", why: null, resolution: null },
    redMain: null, ci: { ...silentCi, ...ci },
    review: { headAccepted: true, fullCovered: false, finalCovered: true, reviewDone: false, lastReviewTaskId: null, recommendation: null },
    merge: { batch: null, place: null, mergeable: "mergeable", inFlight: null, refused: null, approverCanWrite: true, humanRule: null, ejected: null },
  };
}

const waitOf = (n: Next) => {
  assert.equal(n.type, "wait", `expected a wait, got ${n.type}: ${n.why}`);
  return n as Extract<Next, { type: "wait" }>;
};
const askOf = (n: Next) => {
  assert.equal(n.type, "ask", `expected a question, got ${n.type}: ${n.why}`);
  return (n as Extract<Next, { type: "ask" }>).ask;
};
const reportBy = (n: Next): number => Date.parse((waitOf(n).wait.detail as { reportBy?: string }).reportBy ?? "");
const restart = (state: "pending" | "done" | "failed", when: string, runs: number | null) => ({ sent: 1, last: { state, at: when, runs, rerun: runs, error: state === "failed" ? "403" : null } });

test("CI that never reports: the ci wait until the bound, one restart, then a question to the approver", () => {
  // Before the bound: a ci wait whose report timer comes due at the bound, and no write.
  const early = waitOf(next(pr(at(10), {})));
  assert.equal(early.wait.kind, "ci");
  assert.equal(early.effects.length, 0);
  assert.ok(reportBy(early) > Date.parse(at(10)));

  // A slower repo's bound is later: what passes the bound in a fast repo still waits there.
  const bound = reportBy(early);
  const slow = waitOf(next(pr(new Date(bound + 60_000).toISOString(), { medianMs: 60 * 60_000 })));
  assert.equal(slow.effects.length, 0);
  assert.ok(reportBy(slow) > bound);

  // At the bound: one restart of the head's runs, and the item keeps waiting on CI.
  const past = new Date(bound + 60_000).toISOString();
  const restarted = waitOf(next(pr(past, {})));
  assert.equal(restarted.wait.kind, "ci");
  assert.deepEqual(restarted.effects.map((e) => e.kind), ["restart-ci"]);
  // While it is being sent, nothing is sent again.
  assert.equal(waitOf(next(pr(past, { restart: restart("pending", past, null) }))).effects.length, 0);

  // Runs restarted: the bound counts again from the restart; past it the approver is asked, since only a person can start CI.
  const again = waitOf(next(pr(past, { restart: restart("done", past, 2) })));
  assert.equal(again.wait.kind, "ci");
  assert.ok(reportBy(again) > Date.parse(past));
  const later = new Date(reportBy(again) + 60_000).toISOString();
  const silent = askOf(next(pr(later, { restart: restart("done", past, 2) })));
  assert.equal(silent.kind, "cannot");
  assert.equal(silent.cause.kind === "cannot" && silent.cause.rule, "ci-silent");

  // No workflow run at the head, or a restart GitHub refused: asked at once.
  for (const r of [restart("done", past, 0), restart("failed", past, null)]) {
    const q = askOf(next(pr(past, { restart: r })));
    assert.equal(q.cause.kind === "cannot" && q.cause.rule, "ci-silent");
  }

  // The question holds while nothing reports at the head, and is gone once a check reports.
  const open = { id: 1, item: { repo: REPO, number: 7 }, state: "open", ...silent } as unknown as Question;
  assert.equal(causeHolds(open, pr(later, { restart: restart("done", past, 2) })), true);
  assert.equal(causeHolds(open, pr(later, { state: "pending", total: 1, running: 1, restart: restart("done", past, 2) })), false);

  // A person's answer after the restart: the runs are restarted once more, under a new key, and the item waits on CI again.
  const yes = waitOf(next(pr(later, { restart: restart("done", past, 2) }, { triesSince: later })));
  assert.equal(yes.wait.kind, "ci");
  assert.deepEqual(yes.effects.map((e) => e.kind), ["restart-ci"]);
  assert.notEqual(yes.effects[0]?.key, restarted.effects[0]?.key);

  // A check that reports ends it: a running check is an ordinary ci wait with no bound.
  const reported = waitOf(next(pr(new Date(reportBy(again) + 60_000).toISOString(), { state: "pending", total: 1, running: 1, restart: restart("done", past, 2) })));
  assert.equal(reported.wait.kind, "ci");
  assert.equal((reported.wait.detail as { reportBy?: string }).reportBy, undefined);
});

test("a repo with no CI: AutoCraft's build and test is the head's check, and the gate's build of our push counts", async () => {
  mkdirSync(SCRATCH, { recursive: true });
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "ci-report-")), "t.db"));
  const item = { repo: REPO, number: 7 };
  const effect = (id: number, state: EffectRow["state"]): EffectRow => ({
    id, effect: { item, as: null, key: `build-check:${id}`, kind: "build-check", head: HEAD }, state, tries: 0, nextAt: at(0), createdAt: at(0), doneAt: state === "pending" ? null : at(1), error: null, result: null,
  });
  const check = async (o: { effects?: EffectRow[]; made?: MadePush[]; tasks?: Task[]; head?: string } = {}) =>
    await buildCheckOf(db, { head: o.head ?? HEAD, builds: (await loadStepTasks(db, BUILD_CHECK_STEP, [item])).get(`${REPO}#7`) ?? [], effects: o.effects ?? [], made: o.made ?? [], tasks: o.tasks ?? [] });
  const decide = (b: Awaited<ReturnType<typeof check>>) => next(pr(at(5), { ...buildSummary(HEAD, b), noNewFailures: b.state !== "failed", build: b }));
  const plan = [{ name: "test", cmd: ["true"], network: "none" as const, timeoutSec: 10 }];
  const end = async (id: number, state: string, results: unknown[]) =>
    await db.run(db.k.updateTable("build_tasks").set({ state, queued_at: at(2), ended_at: at(3), results: JSON.stringify(results) }).where("id", "=", id));

  // Nothing built yet: not green; next() asks for the build and waits on it.
  const none = await check();
  assert.equal(none.state, "none");
  const asked = waitOf(decide(none));
  assert.equal(asked.wait.kind, "ci");
  assert.deepEqual(asked.effects.map((e) => e.kind), ["build-check"]);
  assert.equal(waitOf(decide(await check({ effects: [effect(1, "pending")] }))).effects.length, 0);

  // Queued: still not green. Its tests failing: red, and the ci-fix reads that build's log.
  const id = await createTask(db, { step: BUILD_CHECK_STEP, repo: REPO, number: 7, headSha: HEAD, plan });
  assert.equal(buildSummary(HEAD, await check({ effects: [effect(1, "done")] })).state, "pending");
  await end(id, "failed", [{ step: "test", exitCode: 101, durationMs: 5, timedOut: false }]);
  const failed = await check({ effects: [effect(1, "done")] });
  assert.equal(buildSummary(HEAD, failed).state, "red");
  assert.deepEqual(buildSummary(HEAD, failed).failingChecks, [BUILD_CHECK_NAME]);
  const fix = decide(failed);
  assert.ok(fix.type === "start-task" && fix.task.kind === "ci-fix", fix.why);
  assert.equal(fix.task.trigger.buildTask, id);

  // A task that never ran a step is a loss: asked again, under a new key.
  await end(id, "lost", []);
  const lost = await check({ effects: [effect(1, "done")] });
  assert.equal(lost.state, "none");
  assert.equal(lost.lost, 1);
  const retry = waitOf(decide(lost));
  assert.notEqual(retry.effects[0]?.key, asked.effects[0]?.key);

  // AutoCraft's own push to a new head: the gate built and tested the change on the push's base, so that head is green.
  const pushed = "b".repeat(40);
  const gateTask = await createTask(db, { step: BUILD_CHECK_STEP, repo: REPO, number: 7, headSha: HEAD, plan, patch: "diff --git a/x b/x\n" });
  await end(gateTask, "done", [{ step: "test", exitCode: 0, durationMs: 5, timedOut: false }]);
  const fixTask = { pushes: true, createdAt: at(-1), endedAt: null } as unknown as Task;
  const push: MadePush = { from: HEAD, to: pushed, action: "cifix-push", at: at(4), lines: 3, landed: true, landedAt: at(4) };
  const gated = await check({ head: pushed, made: [push], tasks: [fixTask] });
  assert.equal(gated.state, "passed");
  assert.equal(buildSummary(pushed, gated).state, "green");

  // The report timer: a ci wait comes due at its bound, and not before.
  await db.run(db.k.insertInto("item_state").values({
    repo: REPO, number: 7, kind: "pr", state: "waiting", goal: "merge", wait_kind: "ci", wait_ref: `head:${HEAD}`, wait_since: at(0),
    wait_detail: JSON.stringify({ head: HEAD, running: 0, total: 0, reportBy: at(30) }), updated_at: at(0),
  }));
  assert.equal((await waitsDue(db, at(20), { after: at(10) })).length, 0);
  assert.deepEqual(await waitsDue(db, at(31), { after: at(20) }), [item]);
});
