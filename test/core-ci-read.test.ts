// The core's CI read (src/item/ci-poll.ts) from the effects job: a PR with a goal whose checks were never stored is read
// from GitHub, and its item leaves the CI wait; a merge pass that throws on one repo ends neither the job nor the CI read,
// and health lists it. A read-only ask on an item with a goal is scheduled whatever the item waits on.
import assert from "node:assert/strict";
import { test } from "node:test";
import { world } from "./world-db.ts";
import type { Db } from "../src/db/index.ts";
import type { Querier } from "../src/mirror.ts";
import { effectsStep, taskWork } from "../src/runner/core-steps.ts";
import { loadPassFaults } from "../src/runner/core-pass-faults.ts";
import { loadItemRow } from "../src/data/item/index.ts";
import { insertTask } from "../src/data/task/index.ts";
import { enqueue } from "../src/effects/outbox.ts";
import { saveUserSettings } from "../src/data/runners/user-settings.ts";
import { queryDb } from "../src/db/query-db.ts";
import { CORE_TIMERS } from "../src/stages/registry.ts";
import { CI_READ_MS } from "../src/runner/core-schedule.ts";
import { ciReadIsDue, readPlan } from "../src/item/ci-poll.ts";
import { CHECKS_PER_QUERY } from "../src/github/pr-checks.ts";
import { putRepos } from "./helpers/repos.ts";

const HEAD = "sha1";

/** GitHub answering a checks query for PR #1 of the query's first repo at HEAD with two green check runs. */
function greenQuerier(): Querier & { asked: number } {
  const run = (name: string) => ({ __typename: "CheckRun", name, status: "COMPLETED", conclusion: "SUCCESS", checkSuite: null });
  const q = {
    spent: 0, remaining: 5000, asked: 0,
    async query(text: string) {
      q.asked++;
      assert.match(text, /a0: repository\([^)]*\) \{\s*pr1: pullRequest\(number: 1\)/);
      return {
        rateLimit: { cost: 1, remaining: 5000, resetAt: new Date(Date.now() + 3_600_000).toISOString() },
        a0: { pr1: {
          number: 1, state: "OPEN", isDraft: false, headRefOid: HEAD, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", maintainerCanModify: true, isCrossRepository: false,
          commits: { nodes: [{ commit: { oid: HEAD, checkSuites: { nodes: [] }, statusCheckRollup: { contexts: { nodes: [run("build"), run("test")] } } } }] },
        } },
      };
    },
  };
  return q as never;
}

test("a goal PR with no stored checks is read from GitHub by the effects job and leaves its CI wait", async () => {
  const w = await (await world()).repo();
  const db = w.db as unknown as Db;
  const q = queryDb(db);
  const now = new Date().toISOString();
  await w.pr(1);
  await w.db.prepare("UPDATE items SET base_ref = 'main', ci_state = 'SUCCESS' WHERE repo = 'app' AND number = 1").run();
  // The checks were never read: nothing outside the merge queue reads them.
  await w.db.prepare("DELETE FROM pr_checks WHERE repo = 'app' AND number = 1").run();
  await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, approved_via, started_by, started_at, started_via, accepted_head, seen_head, wait_kind, wait_ref, wait_since, wait_detail, updated_at)
    VALUES ('app', 1, 'pr', 'waiting', 'merge', 'maint', ?, 'github', 'maint', ?, 'github', ?, ?, 'ci', ?, ?, ?, ?)`)
    .run(now, now, HEAD, HEAD, `head:${HEAD}`, now, JSON.stringify({ head: HEAD, running: 0, total: 0 }), now);
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();

  // The ask needs a workspace environment as well as a Task Runner.
  await q.run(q.k.insertInto("main.build_envs").values({ id: "pods", label: "Pods", kind: "kubernetes", enabled: 1, slots: 1, key_hash: "test", created_at: now }));

  // maint, a maintainer, has a Task Runner online that takes only what maint asks for.
  await w.db.prepare("INSERT INTO access (login, role) VALUES ('maint', 'maintainer')").run();
  const tok = await q.get(q.k.insertInto("main.mcp_tokens").values({ login: "maint", token_hash: "t-maint", label: "test", created_at: now, expires_at: new Date(Date.now() + 86_400_000).toISOString(), kind: "runner", can_run: 1, can_agent: 1 }).returning("id"));
  await q.run(q.k.insertInto("main.remote_helpers").values({ token_id: Number(tok!.id), login: "maint", readiness: "ready", reason: null, harness: "claude", models: JSON.stringify({ top: "claude-opus-4-5", mid: "claude-sonnet-4-5", small: "claude-haiku-4-5" }), reserve: "{}", reported_at: Date.now(), slots: 4, busy: 0, idle_claim_at: Date.now() }));
  await saveUserSettings(db, "maint", { repos: [], manualOnly: true, maxCalls: 4 }, "maint");
  const ask = await insertTask(db, {
    item: { repo: "app", number: 1 }, kind: "do", scope: "read-only", pushes: false, instruction: "what does check.sh test?", trigger: {},
    requestedBy: { login: "maint", at: now, via: "github" }, headAtStart: HEAD,
  }, now);
  assert.ok((await taskWork(db, now)).some((t) => t.id === ask.id), "an ask on an item waiting for CI is scheduled");

  // The merge pass of the repo, which a request-merge wakes, throws.
  await enqueue(db, [{ item: { repo: "app", number: 1 }, as: null, key: "rm:1", kind: "request-merge", head: HEAD }], now);
  const gh = greenQuerier();
  const merge = { run: async () => { throw new Error("the batch did not form"); } };
  const logs: string[] = [];
  await effectsStep(db, now, { querier: gh, send: async () => ({ ok: true, result: null }), merge: merge as never }, { log: (l) => logs.push(l) });

  assert.equal(gh.asked, 1, "the checks were read once");
  const row = await loadItemRow(db, { repo: "app", number: 1 });
  assert.ok(row, "the item has a row");
  assert.ok(!(row.wait?.kind === "ci" && row.wait.ref === `head:${HEAD}`), `the item no longer waits for CI at its head: ${row.state} ${JSON.stringify(row.wait)}`);
  assert.ok((await taskWork(db, now)).some((t) => t.id === ask.id), "the ask is still scheduled");
  assert.ok(logs.some((l) => l.includes("the batch did not form")), "the failed merge pass is logged");
  assert.deepEqual((await loadPassFaults(db)).map((f) => `${f.pass} ${f.repo}`), ["merge app"], "health lists the failed merge pass");

  // A later pass with nothing failing clears it.
  await effectsStep(db, new Date(Date.now() + CI_READ_MS).toISOString(), { querier: gh, send: async () => ({ ok: true, result: null }), merge: { run: async () => ({ events: [], batches: [] }) } as never });
  assert.deepEqual(await loadPassFaults(db), []);
});

test("the CI read's registered period is the one the code uses", () => {
  assert.equal(CORE_TIMERS.find((x) => x.name === "CI read")?.everyMs, CI_READ_MS);
});

test("a PR whose checks all ran skipped is not read again while GitHub's rollup reads SUCCESS", () => {
  const later = Date.now();
  const fetchedAt = new Date(later - 2 * CI_READ_MS).toISOString();
  const row = { repo: "app", number: 1, waitKind: "access", waitRef: null, head: HEAD, ciState: "SUCCESS", checksHead: HEAD, overall: "none", mergeable: "MERGEABLE", fetchedAt, anyChecks: true };
  assert.equal(ciReadIsDue(row, later), false, "skipped-only checks match a SUCCESS rollup");
  assert.equal(ciReadIsDue({ ...row, anyChecks: false }, later), true, "no stored checks against a SUCCESS rollup is a change");
});

test("a queued PR whose rollup is PENDING only for AutoCraft's own merge check is not read again", () => {
  const later = Date.now();
  const fetchedAt = new Date(later - 2 * CI_READ_MS).toISOString();
  const row = { repo: "app", number: 1, waitKind: "ci", waitRef: "queue:app", head: HEAD, ciState: "PENDING", checksHead: HEAD, overall: "success", mergeable: "MERGEABLE", fetchedAt, anyChecks: true };
  assert.equal(ciReadIsDue({ ...row, ownPending: true }, later), false, "our in-progress check is the pending one");
  assert.equal(ciReadIsDue(row, later), true, "without our check, PENDING against green is a change");
  assert.equal(ciReadIsDue({ ...row, ownPending: true, overall: "failure" }, later), true, "a stored failure would roll up as FAILURE");
  assert.equal(ciReadIsDue({ ...row, ownPending: true, overall: "pending" }, later), true, "stored pending checks may have gone green behind our check");
});

test("one CI read packs several repos' due PRs into queries of at most the per-query limit; a repo with no known owner fails alone", async () => {
  const w = await world();
  await putRepos(w.db, { name: "lib", visibility: "public", default_branch: "main" });
  const prs = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ number: from + i }));
  const due = new Map([["app", prs(1, CHECKS_PER_QUERY + 10)], ["lib", prs(1, 5)], ["gone-repo", prs(1, 3)]]);
  const { queries, failed } = readPlan(due);
  assert.deepEqual([...failed.keys()], ["gone-repo"]);
  assert.ok(queries.every((q) => q.reduce((n, p) => n + p.numbers.length, 0) <= CHECKS_PER_QUERY), "no query is over the limit");
  assert.ok(queries.some((q) => new Set(q.map((p) => p.repo)).size > 1), "a query reads more than one repo");
  const read = queries.flat().map((p) => p.numbers.map((n) => `${p.repo}#${n}`)).flat().sort();
  assert.deepEqual(read, ["app", "lib"].flatMap((r) => due.get(r)!.map((x) => `${r}#${x.number}`)).sort(), "every due PR of the readable repos once");
  w.close();
});
