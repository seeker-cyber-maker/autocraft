// Core v2 no-new-failures rule (design 4.3): failures are keyed by test id or location, never by check name.
import assert from "node:assert/strict";
import { test } from "node:test";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { saveMainFailures, savePrHeadFailures, type CheckFailures } from "../src/data/merge/index.ts";
import { noNewFailures } from "../src/mainci/no-new.ts";
import type { PrFacts } from "../src/item/contract.ts";

const at = "2026-11-29T00:00:00.000Z";
const main = "a".repeat(40);

test("a PR and main fail the same test in differently named checks: not new; another test or a red-main target is new", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  await db.run(db.k.insertInto("main_ci").values({ repo: "app", head_sha: main, branch: "main", state: "red", failing: "[]", checks: "[]", committed_at: at, headline: null, first_seen_at: at, state_changed_at: at, updated_at: at }));
  const check: CheckFailures = { steps: [{ step: "test", keys: ["test a::t1", "src/x.rs:3"], targets: [], crash: false }], tests: ["a::t1"], summary: null, bad: null, runId: 1 };
  await saveMainFailures(db, { repo: "app", headSha: main, state: "read", keys: { "linux / test": check }, reason: null, readAt: at });
  const now = Date.parse(at) + 1000;
  const same = [{ id: "a::t1", check: "windows / unit" }];
  assert.equal(await noNewFailures(db, "app", { head: "p", base: main }, same, null, now), true);
  assert.equal(await noNewFailures(db, "app", { head: "p", base: null }, [{ id: "?", location: "src/x.rs:3" }], null, now), true);
  assert.equal(await noNewFailures(db, "app", { head: "p", base: main }, [...same, { id: "a::t2" }], null, now), false);
  assert.equal(await noNewFailures(db, "app", { head: "p", base: main }, same, same, now), false);
});

test("an unread main log is unknown, then new after the bound", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  await db.run(db.k.insertInto("main_ci").values({ repo: "app", head_sha: main, branch: "main", state: "red", failing: "[]", checks: "[]", committed_at: at, headline: null, first_seen_at: at, state_changed_at: at, updated_at: at }));
  const t = Date.parse(at);
  assert.equal(await noNewFailures(db, "app", { head: "p", base: main }, [{ id: "a::t1" }], null, t + 1000), "unknown");
  assert.equal(await noNewFailures(db, "app", { head: "p", base: main }, [{ id: "a::t1" }], null, t + 25 * 3600_000), false);
});

test("a PR head whose log stays unread is unknown, then new a day after its first unread read, also across restarts", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  await db.run(db.k.insertInto("main_ci").values({ repo: "app", head_sha: main, branch: "main", state: "red", failing: "[]", checks: "[]", committed_at: at, headline: null, first_seen_at: at, state_changed_at: at, updated_at: at }));
  const unread = async () => ({ kind: "unread" as const, why: "not yet", failure: { head: "p9", checks: [] }, permanent: false });
  const byCheck = [{ id: "check:win / unit", check: "win / unit" }];
  const t = Date.parse(at);
  // Each call reads the log afresh, as after a restart: the bound comes from the stored first unread read.
  assert.equal(await noNewFailures(db, "app", { head: "p9", base: null }, byCheck, null, t + 1000, unread), "unknown");
  assert.equal(await noNewFailures(db, "app", { head: "p9", base: null }, byCheck, null, t + 23 * 3600_000, unread), "unknown");
  assert.equal(await noNewFailures(db, "app", { head: "p9", base: null }, byCheck, null, t + 25 * 3600_000, unread), false);
});

test("a PR head read by an earlier process is judged from its stored read, without reading its logs again", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  await db.run(db.k.insertInto("main_ci").values({ repo: "app", head_sha: main, branch: "main", state: "red", failing: "[]", checks: "[]", committed_at: at, headline: null, first_seen_at: at, state_changed_at: at, updated_at: at }));
  const check: CheckFailures = { steps: [{ step: "test", keys: ["test a::t1"], targets: [], crash: false }], tests: ["a::t1"], summary: null, bad: null, runId: 1 };
  await saveMainFailures(db, { repo: "app", headSha: main, state: "read", keys: { "linux / test": check }, reason: null, readAt: at });
  await savePrHeadFailures(db, { repo: "app", headSha: "p5", state: "read", keys: { "win / unit": check }, reason: null, readAt: at });
  const noRead = async (): Promise<never> => { throw new Error("read the logs again"); };
  assert.equal(await noNewFailures(db, "app", { head: "p5", base: main }, [{ id: "check:win / unit", check: "win / unit" }], null, Date.parse(at) + 1000, noRead), true);
});

test("a red PR whose failing check is named by the mirror passes when its log's failures are main's, whatever the check names", async () => {
  const { ciFacts } = await import("../src/item/facts.ts");
  const { saveChecks } = await import("../src/github/pr-checks.ts");
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  await db.run(db.k.insertInto("main_ci").values({ repo: "app", head_sha: main, branch: "main", state: "red", failing: "[]", checks: "[]", committed_at: at, headline: null, first_seen_at: at, state_changed_at: at, updated_at: at }));
  const mainCheck: CheckFailures = { steps: [{ step: "test", keys: ["test a::t1"], targets: [], crash: false }], tests: ["a::t1"], summary: null, bad: null, runId: 1 };
  await saveMainFailures(db, { repo: "app", headSha: main, state: "read", keys: { "linux / test": mainCheck }, reason: null, readAt: at });
  const item = { repo: "app", number: 7 };
  const fail = (test: string) => async () => ({ kind: "failure" as const, failure: { head: "h", checks: [{ name: "win / unit", conclusion: "failure", runId: 2, steps: [{ job: "j", step: "test", tail: `---- ${test} stdout ----\nthread '${test}' panicked at src/x.rs:3:1:\nboom\n\nfailures:\n    ${test}\n` }] }] } });
  const save = async (head: string) => await saveChecks(db, [{ repo: "app", number: 7, head_oid: head, state: "OPEN", is_draft: false, overall: "failure", checks: [{ name: "win / unit", state: "failure", conclusion: "failure", run: 2 }], mergeable: "MERGEABLE", maintainer_can_modify: true }], at);
  await save("h1");
  assert.equal((await ciFacts(db, item, "h1", null, { readHead: fail("a::t1") })).noNewFailures, true);
  await save("h2");
  assert.equal((await ciFacts(db, item, "h2", null, { readHead: fail("a::other") })).noNewFailures, false);
  await save("h3");
  const unread = async () => ({ kind: "unread" as const, why: "not yet", failure: { head: "h3", checks: [] }, permanent: false });
  assert.equal((await ciFacts(db, item, "h3", null, { readHead: unread })).noNewFailures, "unknown");
});

// ---- the run's base (inventory ci 5), a read made while checks ran (ci 8), triage before a CI fix (ci 1, 2) ----------------

const later = "b".repeat(40);
const mainRow = (sha: string, state: string, seen: string) => ({ repo: "app", head_sha: sha, branch: "main", state, failing: "[]", checks: "[]", committed_at: seen, headline: null, first_seen_at: seen, state_changed_at: seen, updated_at: seen });
const panics = (test: string) => `---- ${test} stdout ----\nthread '${test}' panicked at src/x.rs:3:1:\nboom\n\nfailures:\n    ${test}\n`;

test("a PR's failures are main's only where its run's merge commit held a red default branch", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  const t0 = "2026-11-29T00:00:00.000Z", t1 = "2026-11-29T02:00:00.000Z";
  // The default branch was green at t0 and broke a::t1 at t1.
  await db.run(db.k.insertInto("main_ci").values(mainRow(main, "green", t0)));
  await db.run(db.k.insertInto("main_ci").values(mainRow(later, "red", t1)));
  const mainCheck: CheckFailures = { steps: [{ step: "test", keys: ["test a::t1"], targets: [], crash: false }], tests: ["a::t1"], summary: null, bad: null, runId: 1 };
  await saveMainFailures(db, { repo: "app", headSha: later, state: "read", keys: { "linux / test": mainCheck }, reason: null, readAt: t1 });
  const readAt = (head: string, run: { attempt: number; createdAt: string } | null) => async () => ({ kind: "failure" as const, failure: { head, checks: [{ name: "unit", conclusion: "failure", runId: 5, run, steps: [{ job: "j", step: "test", tail: panics("a::t1") }] }] } });
  const byCheck = [{ id: "check:unit", check: "unit" }];
  const now = Date.parse(t1) + 3600_000;
  // Ran on the green branch: the PR broke a::t1 itself, though the default branch fails it now.
  assert.equal(await noNewFailures(db, "app", { head: "early", base: null }, byCheck, null, now, readAt("early", { attempt: 1, createdAt: "2026-11-29T01:00:00.000Z" })), false);
  // A rerun keeps the merge commit of its first attempt.
  assert.equal(await noNewFailures(db, "app", { head: "rerun", base: null }, byCheck, null, now, readAt("rerun", { attempt: 2, createdAt: "2026-11-29T01:00:00.000Z" })), false);
  // Ran after the default branch broke it: the failure is the default branch's.
  assert.equal(await noNewFailures(db, "app", { head: "after", base: null }, byCheck, null, now, readAt("after", { attempt: 1, createdAt: "2026-11-29T02:30:00.000Z" })), true);
  // A push run tested the branch alone.
  assert.equal(await noNewFailures(db, "app", { head: "push", base: null }, byCheck, null, now, readAt("push", null)), false);
});

test("a stored read that lacks a failing check is read again, and a check still missing then counts as new", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  await db.run(db.k.insertInto("main_ci").values(mainRow(main, "red", at)));
  const check: CheckFailures = { steps: [{ step: "test", keys: ["test a::t1"], targets: [], crash: false }], tests: ["a::t1"], summary: null, bad: null, runId: 1 };
  await saveMainFailures(db, { repo: "app", headSha: main, state: "read", keys: { "linux / test": check }, reason: null, readAt: at });
  // Read while "win / unit" still ran: only "linux / test" is in it.
  await savePrHeadFailures(db, { repo: "app", headSha: "p6", state: "read", keys: { "linux / test": check }, reason: null, readAt: at });
  let reads = 0;
  const both = async () => { reads++; return { kind: "failure" as const, failure: { head: "p6", checks: ["linux / test", "win / unit"].map((name) => ({ name, conclusion: "failure", runId: 2, steps: [{ job: "j", step: "test", tail: panics("a::t1") }] })) } }; };
  const failing = ["linux / test", "win / unit"].map((c) => ({ id: `check:${c}`, check: c }));
  assert.equal(await noNewFailures(db, "app", { head: "p6", base: main }, failing, null, Date.parse(at) + 1000, both), true);
  assert.equal(reads, 1);
  const none = async () => { reads++; return { kind: "failure" as const, failure: { head: "p7", checks: [] } }; };
  assert.equal(await noNewFailures(db, "app", { head: "p7", base: main }, [{ id: "check:status", check: "status" }], null, Date.parse(at) + 1000, none), false);
  assert.equal(await noNewFailures(db, "app", { head: "p7", base: main }, [{ id: "check:status", check: "status" }], null, Date.parse(at) + 2000, none), false);
  assert.equal(reads, 2, "the stand-in is stored: no read at every pass");
});

test("triage: a network error with no code error is transient; failed tests outside the PR's files are flaky, tied ones are not", async () => {
  const { headFailures } = await import("../src/mainci/no-new.ts");
  const { infraOnly, unrelatedTests } = await import("../src/task/ci-triage.ts");
  const read = (tail: string) => headFailures({ head: "h", checks: [{ name: "unit", conclusion: "failure", runId: 1, steps: [{ job: "j", step: "test", tail }] }] });
  assert.ok(infraOnly(read("warning: spurious network error (2 tries remaining): Could not resolve host: index.crates.io\n"), ["unit"]));
  assert.ok(!infraOnly(read("connection reset by peer\nerror[E0425]: cannot find value `x`\n"), ["unit"]));
  const flaky = read(`${panics("net::tests::retries")}test result: FAILED. 1 failed\n`);
  assert.deepEqual(unrelatedTests(flaky, ["unit"], ["src/ui/button.rs"]), ["net::tests::retries"]);
  assert.deepEqual(unrelatedTests(flaky, ["unit"], ["src/net.rs"]), [], "the failing test's module is a changed file");
  assert.deepEqual(unrelatedTests(flaky, ["unit"], ["src/x.rs"]), [], "the panic is in a changed file");
  assert.deepEqual(unrelatedTests(read(`error[E0308]: mismatched types\n${panics("net::tests::retries")}`), ["unit"], ["src/ui/button.rs"]), []);
});

test("next(): red CI with checks still running waits; flaky tests rerun once before a CI fix", async () => {
  const { next } = await import("../src/item/next.ts");
  const by = { login: "mira", at, via: "github" as const };
  const ready = { first: "mira", ready: true };
  const facts = (ci: Partial<PrFacts["ci"]>): PrFacts => ({
    kind: "pr", item: { repo: "app", number: 7 }, now: at, question: null, live: { pushing: null, readOnly: [] }, tries: {}, ownRunners: {}, repins: {},
    row: {
      item: { repo: "app", number: 7 }, kind: "pr", state: "idle", goal: "merge", fullReview: false, started: by, approved: by, acceptedHead: "h1", seenHead: null,
      weight: 5, parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null, mergeRefused: null, triesSince: null, wait: null, parked: null,
      prNumber: null, redMain: null, ignored: [], version: 1, updatedAt: at,
    },
    runner: { review: ready, fix: ready, "ci-fix": ready, conflict: ready, implement: ready }, pods: { workspace: true, build: true }, paused: {}, infra: {},
    github: { state: "open", draft: false, head: "h1", base: "main", defaultBranch: "main", author: "lee", authorActiveAt: null, fork: false, maintainerCanModify: true },
    landing: { to: "branch", why: null, resolution: null },
    redMain: null,
    ci: { head: "h1", state: "red", total: 4, running: 0, failing: [{ id: "check:unit", check: "unit" }], failingChecks: ["unit"], failingRunIds: ["r1"], transient: false, rerunsAtHead: 0, noNewFailures: false, fresh: true, forkRunsAwaiting: false, forkApprovalRefused: null, touchesWorkflows: false, ...ci },
    review: { headAccepted: true, fullCovered: false, finalCovered: true, reviewDone: false, lastReviewTaskId: null, recommendation: null },
    merge: { batch: null, behind: null, mergeable: "mergeable", inFlight: null, refused: null, approverCanWrite: true, approverToken: true, humanRule: null, failedAlone: null },
  });
  const running = next(facts({ running: 2, noNewFailures: "unknown" }));
  assert.ok(running.type === "wait" && running.wait.kind === "ci" && running.effects.length === 0, running.why);
  const flaky = next(facts({ flakyTests: ["net::tests::retries"] }));
  assert.ok(flaky.type === "wait" && flaky.effects.some((e) => e.kind === "rerun-failed"), flaky.why);
  const again = next(facts({ flakyTests: ["net::tests::retries"], rerunsAtHead: 1 }));
  assert.ok(again.type === "start-task" && again.task.kind === "ci-fix", again.why);
});

// ---- a check with a push and a pull_request run (G7b); a failure that names nothing while the default branch fails it (G7a, G7c) ----

test("a check with a push and a pull_request run is read from the pull_request run, so the default branch's failure is excused", async () => {
  const { excusedChecks, COMPARE_CAP } = await import("../src/mainci/no-new.ts");
  const { readFailure } = await import("../src/task/ci-logs.ts");
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  await db.run(db.k.insertInto("main_ci").values(mainRow(main, "red", at)));
  const greeting: CheckFailures = { steps: [{ step: "test", keys: ["test greeting"], targets: [], crash: false }], tests: ["greeting"], summary: null, bad: null, runId: 1 };
  await saveMainFailures(db, { repo: "app", headSha: main, state: "read", keys: { check: greeting }, reason: null, readAt: at });
  // Both runs of `check` at a same-repo branch's head; the push run (10) tested the branch alone and failed another test.
  const fakeGh = (pr: "failure" | "success") => async (args: string[]): Promise<string> => {
    const a = args.join(" ");
    if (a.includes("/check-runs")) {
      return JSON.stringify({ check_runs: [
        { id: 1, name: "check", status: "completed", conclusion: "failure", details_url: "https://github.com/o/app/actions/runs/10/job/1", started_at: at },
        { id: 2, name: "check", status: "completed", conclusion: pr, details_url: "https://github.com/o/app/actions/runs/11/job/2", started_at: at },
      ] });
    }
    if (a.includes("actions/runs/10")) return JSON.stringify({ event: "push", created_at: at });
    if (a.includes("actions/runs/11")) return JSON.stringify({ event: "pull_request", created_at: at });
    if (a.startsWith("run view 11")) return panics("greeting").split("\n").map((l) => `check\tRun ./check.sh\t${l}`).join("\n");
    if (a.startsWith("run view 10")) return panics("other").split("\n").map((l) => `check\tRun ./check.sh\t${l}`).join("\n");
    throw new Error(`unexpected gh ${a}`);
  };
  const now = Date.parse(at) + 1000;
  const read = (pr: "failure" | "success") => async (_db: unknown, repo: string, head: string) => await readFailure(fakeGh(pr), repo, head, [], { cap: COMPARE_CAP });
  assert.deepEqual(await excusedChecks(db, "app", { head: "p1", base: null }, ["check"], null, now, read("failure")), ["check"]);
  // The pull_request run passed: the check fails nothing the comparison reads.
  assert.deepEqual(await excusedChecks(db, "app", { head: "p2", base: null }, ["check"], null, now, read("success")), ["check"]);
});

test("two workflows with a same-named check are each compared: a new failure in one is not excused by the other passing", async () => {
  const { excusedChecks, COMPARE_CAP } = await import("../src/mainci/no-new.ts");
  const { readFailure } = await import("../src/task/ci-logs.ts");
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  await db.run(db.k.insertInto("main_ci").values(mainRow(main, "red", at)));
  const greeting: CheckFailures = { steps: [{ step: "test", keys: ["test greeting"], targets: [], crash: false }], tests: ["greeting"], summary: null, bad: null, runId: 1 };
  await saveMainFailures(db, { repo: "app", headSha: main, state: "read", keys: { build: greeting }, reason: null, readAt: at });
  const later = "2026-11-29T00:05:00.000Z";
  const fakeGh = async (args: string[]): Promise<string> => {
    const a = args.join(" ");
    if (a.includes("/check-runs")) {
      return JSON.stringify({ check_runs: [
        { id: 1, name: "build", status: "completed", conclusion: "failure", details_url: "https://github.com/o/app/actions/runs/20/job/1", started_at: at },
        { id: 2, name: "build", status: "completed", conclusion: "success", details_url: "https://github.com/o/app/actions/runs/21/job/2", started_at: later },
      ] });
    }
    if (a.includes("actions/runs/20")) return JSON.stringify({ event: "pull_request", created_at: at, workflow_id: 100, path: ".github/workflows/ci.yml" });
    if (a.includes("actions/runs/21")) return JSON.stringify({ event: "pull_request", created_at: later, workflow_id: 200, path: ".github/workflows/docs.yml" });
    if (a.startsWith("run view 20")) return panics("other").split("\n").map((l) => `build\tRun ./check.sh\t${l}`).join("\n");
    throw new Error(`unexpected gh ${a}`);
  };
  const read = async (_db: unknown, repo: string, head: string) => await readFailure(fakeGh, repo, head, [], { cap: COMPARE_CAP });
  assert.deepEqual(await excusedChecks(db, "app", { head: "p3", base: null }, ["build"], null, Date.parse(later) + 1000, read), []);
});

test("a failure that names nothing waits while the default branch fails the same check (bounded with no red-main PR), updates once it is green, and a PR-only one is ci-fix", async () => {
  const { world, CHECK } = await import("./world-db.ts");
  const { loadFacts } = await import("../src/item/facts.ts");
  const { next } = await import("../src/item/next.ts");
  const { waitLine } = await import("../src/item/line.ts");
  const w = await (await world()).repo();
  const t0 = "2026-11-29T00:00:00.000Z", t1 = "2026-11-29T01:00:00.000Z", t2 = "2026-11-29T03:00:00.000Z";
  const red = "c".repeat(40), green = "d".repeat(40);
  const head = (sha: string, state: string, seen: string, failing: string[]) =>
    w.db.run(w.db.k.insertInto("main_ci").values({ ...mainRow(sha, state, seen), failing: JSON.stringify(failing.map((name) => ({ name, url: null }))) }));
  await head(main, "green", t0, []);
  await head(red, "red", t1, [CHECK]);
  // The default branch's log names no test or location either (a plain grep in a script).
  const plain: CheckFailures = { steps: [{ step: "Run ./check.sh", keys: [], targets: [], crash: false }], tests: [], summary: null, bad: null, runId: 3 };
  await saveMainFailures(w.db, { repo: "app", headSha: red, state: "read", keys: { [CHECK]: plain }, reason: null, readAt: t1 });
  const failsIn = async (n: number, check: string) => {
    await w.pr(n, { ci: "failure" });
    await w.db.prepare("UPDATE items SET base_ref = 'main' WHERE repo = 'app' AND number = ?").run(n);
    await w.db.prepare("UPDATE pr_checks SET checks = ? WHERE repo = 'app' AND number = ?").run(JSON.stringify([{ name: check, state: "failure", conclusion: "failure", run: 20 + n }]), n);
    await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, accepted_head, wait_kind, wait_ref, wait_since, updated_at)
      VALUES ('app', ?, 'pr', 'waiting', 'merge', 'mira', ?, ?, 'ci', ?, ?, ?)`).run(n, t1, `sha${n}`, `head:sha${n}`, t1, t1);
    await w.db.prepare(`INSERT INTO tasks (repo, number, kind, scope, pushes, trigger, head_at_start, state, outcome, created_at, ended_at)
      VALUES ('app', ?, 'review', 'final', 0, '{}', ?, 'done', 'replied', ?, ?)`).run(n, `sha${n}`, t1, t1);
  };
  await failsIn(5, CHECK);
  await failsIn(6, "unit");
  const readHead = async (_db: unknown, _repo: string, h: string) => ({ kind: "failure" as const, failure: { head: h, checks: [{ name: h === "sha5" ? CHECK : "unit", conclusion: "failure", runId: 25, run: { attempt: 1, createdAt: "2026-11-29T01:30:00.000Z" }, steps: [{ job: "j", step: "Run ./check.sh", tail: "Error: Process completed with exit code 1.\n" }] }] } });
  const deps = { readHead, tested: async (_r: string, _n: number, _h: string, shas: readonly string[]) => new Set(shas), freshness: async () => ({ fresh: true as const }), sensitive: async () => [] };
  const plan = async (n: number, now: string) => next((await loadFacts(w.db, { repo: "app", number: n }, now, deps))!);

  const waits = await plan(5, t2);
  assert.ok(waits.type === "wait" && waits.wait.kind === "ci" && waits.wait.ref === "main:app", `the default branch's failure gets no CI fix: ${waits.why}`);
  assert.match(waitLine(waits.wait), /to pass on the default branch; ends when it is green there/);
  // No red-main PR carries the delay (the repo has no Fix red main approval): the wait keeps its Delayed bound.
  const { delayedAfter } = await import("../src/item/contract.ts");
  assert.notEqual(delayedAfter(waits.wait), null);
  const own = await plan(6, t2);
  assert.ok(own.type === "start-task" && own.task.kind === "ci-fix", `a check red only on the PR is the PR's to fix: ${own.why}`);

  await head(green, "green", "2026-11-29T04:00:00.000Z", []);
  const updates = await plan(5, "2026-11-29T05:00:00.000Z");
  assert.ok(updates.type === "start-task" && updates.task.kind === "update", `the default branch is green again: ${updates.why}`);
});
