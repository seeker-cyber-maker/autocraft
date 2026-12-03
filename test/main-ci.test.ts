// CI on the default branch: the state of a head from its checks, the culprit and red_since from the heads seen,
// and what the branch counts as while its newest head's checks run.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { classify, derive, prNumberOf, type HeadRow, type MainCheck } from "../src/mainci/classify.ts";
import { mainCiRepos, pollMainCi, redMainHeads } from "../src/mainci/index.ts";
import { loadTrip, loadTrips, tripStage } from "../src/data/control/index.ts";
import type { Querier } from "../src/mirror.ts";
import { saveMainHeads } from "../src/data/mirror/mainci.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

const c = (name: string, state: MainCheck["state"]): MainCheck => ({ name, state, url: null });

test("classify: gate failures are red, optional failures are not, pending is running", () => {
  assert.equal(classify([]), "none");
  assert.equal(classify([c("gate / test", "success"), c("lint", "skipped")]), "green");
  assert.equal(classify([c("gate / test", "failure"), c("lint", "success")]), "red");
  assert.equal(classify([c("gate / test", "success"), c("sonar", "failure")]), "optional");
  assert.equal(classify([c("gate / test", "pending"), c("sonar", "failure")]), "running");
  assert.equal(classify([c("gate / test", "failure"), c("other", "pending")]), "red");
  assert.equal(classify([c("build", "failure")]), "red", "no gate check: any failure counts");
  assert.equal(classify([c("build", "success"), c("sonar", "failure")], ["sonar"]), "optional");
  assert.equal(classify([c("build", "failure"), c("sonar", "failure")], ["sonar"]), "red");
  assert.equal(classify([c("build", "success"), c("sonarcloud / SonarCloud Scan", "failure")], ["sonarcloud / SonarCloud Scan"]), "optional", "no gate check: only listed checks failed");
  assert.equal(classify([c("build", "success"), c("sonarcloud / SonarCloud Scan", "failure")]), "red", "unlisted");
  assert.equal(classify([c("build", "success"), c("sonarcloud / Tests 1/4", "failure")], ["sonarcloud / *"]), "optional", "a prefix entry matches the workflow's jobs");
  assert.equal(classify([c("build", "success"), c("sonar-other", "failure")], ["sonarcloud / *"]), "red", "a name outside the prefix still counts");
  assert.equal(classify([c("build", "success"), c("sonar", "failure")], ["*"]), "red", "a bare * matches nothing");
});

test("prNumberOf reads merge commits and squash titles", () => {
  assert.equal(prNumberOf("Merge pull request #412 from fork/x"), 412);
  assert.equal(prNumberOf("Fix export (#88)"), 88);
  assert.equal(prNumberOf("Bump version"), null);
});

const row = (sha: string, state: HeadRow["state"], at: string): HeadRow => ({ sha, state, committedAt: at, headline: `Change ${sha} (#${sha.length})`, firstSeenAt: at, stateChangedAt: at });

test("derive: the culprit is the first red head after the last green one", () => {
  const d = derive([row("a", "green", "2026-01-01"), row("b", "running", "2026-01-02"), row("c", "red", "2026-01-03"), row("d", "red", "2026-01-04")])!;
  assert.equal(d.current.sha, "d");
  assert.equal(d.lastGreenSha, "a");
  assert.equal(d.culprit?.sha, "c");
  assert.equal(d.redSince, "2026-01-03");
  assert.equal(d.culprit?.pr, 1);
});

test("derive: a green head ends the red run; with no green head the oldest red head is the culprit", () => {
  const green = derive([row("a", "red", "2026-01-01"), row("b", "green", "2026-01-02")])!;
  assert.equal(green.redSince, null);
  assert.equal(green.culprit, null);
  assert.equal(green.lastGreenSha, "b");
  const never = derive([row("a", "red", "2026-01-01"), row("b", "red", "2026-01-02")])!;
  assert.equal(never.culprit?.sha, "a");
  assert.equal(never.lastGreenSha, null);
  assert.equal(derive([]), null);
});

test("a red branch stays red while a head's checks run, also a rerun of the red head, comparing with its red head, until a head goes green", async () => {
  mkdirSync(SCRATCH, { recursive: true });
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "main-ci-")), "t.db"));
  const at = (min: number) => new Date(Date.parse("2026-01-01T00:00:00Z") + min * 60_000).toISOString();
  const ms = (min: number) => Date.parse(at(min));
  await db.run(db.k.insertInto("tracked_repos").values({ name: "app", added_by: "op", added_at: at(0), pipeline: 1 }));
  // A poll reading `sha` (committed at `committed`) in `state` at minute `min`.
  const poll = async (sha: string, committed: number, state: string, min: number, failing: string[] = []) => await saveMainHeads(db, [{
    repo: "app", sha, branch: "main", state, failing: JSON.stringify(failing.map((name) => ({ name, url: null }))), checks: "[]", committed_at: at(committed), headline: `Change ${sha}`,
  }], at(min));
  // Red, and the head a PR's failures are compared with.
  const held = async (nowMs: number) => (await redMainHeads(db, nowMs)).get("app")?.sha === "b";
  const row = async (nowMs: number) => (await mainCiRepos(db, [], nowMs))[0]!;

  await poll("a", 0, "green", 0);
  await poll("b", 10, "red", 10, ["gate / test"]);
  // The red head's failed jobs are rerun: the same head runs again.
  await poll("b", 10, "running", 12);
  assert.equal(await held(ms(13)), true);
  assert.deepEqual([(await row(ms(13))).state, (await row(ms(13))).headState, (await row(ms(13))).culprit?.sha], ["red", "running", "b"]);
  await poll("b", 10, "red", 14, ["gate / test"]);

  await poll("c", 20, "running", 20);
  await poll("d", 30, "running", 30);
  assert.equal(await held(ms(35)), true);
  const r = await row(ms(35));
  assert.deepEqual([r.state, r.headState, r.headSha, r.culprit?.sha, r.failing.map((f) => f.name)], ["red", "running", "d", "b", ["gate / test"]]);

  // A head without checks may still be registering them; past that it is a repo without CI and holds nothing.
  await poll("e", 40, "none", 40);
  assert.equal(await held(ms(45)), true);
  const until = (await redMainHeads(db, ms(45))).get("app")?.until;
  assert.ok(until && until > ms(45) && until <= ms(60), "the hold names when its grace ends");
  assert.equal(await held(ms(60)), false);

  await poll("f", 70, "green", 70);
  assert.equal(await held(ms(75)), false);
  assert.equal((await row(ms(75))).culprit, null);
});

test("a red main after AutoCraft's merge trips no merge breaker, and the cut-over retires the old core's push and merge breakers", async () => {
  mkdirSync(SCRATCH, { recursive: true });
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "main-ci-")), "t.db"));
  const t = (min: number) => new Date(Date.now() - 60 * 60_000 + min * 60_000).toISOString();
  for (const name of ["app", "svc"]) {
    await db.run(db.k.insertInto("tracked_repos").values({ name, added_by: "op", added_at: t(0), pipeline: 1 }));
    await putRepos(db, { name, visibility: "public", synced_at: t(0) });
    await db.run(db.k.insertInto("merges").values({ repo: name, number: 7, head_oid: "h7", at: t(1), run_id: "r", path: "rule", outcome: "merged" }));
  }
  const client: Querier = {
    spent: 0, remaining: null,
    query: async (_q, vars) => Object.fromEntries(Object.entries(vars).map(([k, owner]) => [k.replace("o", "r"), { defaultBranchRef: { name: "main", target: {
      oid: "a1", committedDate: new Date().toISOString(), messageHeadline: `Merge pull request #7 from ${owner}/x`,
      statusCheckRollup: { contexts: { nodes: [{ __typename: "CheckRun", name: "gate / test", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: null }] } } } } }])) as never,
  };
  await pollMainCi(db, client);
  assert.equal((await mainCiRepos(db)).filter((r) => r.state === "red" && r.culprit?.pr === 7).length, 2);
  assert.deepEqual([...(await loadTrips(db)).keys()], []);

  // Trips the old core left: merges after red mains, a post-merge defect, a push stage everywhere; and the outside-surge breaker.
  await tripStage(db, [{ key: "merge:app", reason: "main CI of app is red after our merge of #1", evidence: ["main-ci:app#1@e1e1e1e1"], at: t(2) }]);
  await tripStage(db, [{ key: "merge:lib", reason: "the post-merge review of lib#3 found 1 defect", evidence: ["lib#3"], at: t(2) }]);
  await tripStage(db, [{ key: "cifix", reason: "broken pushes in 2 repos", evidence: ["app#2@a2a2a2a2", "svc#4@b4b4b4b4"], at: t(2) }]);
  await tripStage(db, [{ key: "outside-surge", reason: "too many outside items", evidence: [], at: t(2) }]);
  const { migrate } = await import("../src/item/migrate.ts");
  const keys = (r: { breakers: { key: string }[] }) => r.breakers.map((b) => b.key).sort();
  assert.deepEqual(keys(await migrate(db, { dryRun: true, now: t(3) })), ["cifix", "merge:app", "merge:lib"]);
  assert.equal((await loadTrip(db, "merge:app"))?.active, true, "a dry run retires nothing");
  assert.deepEqual(keys(await migrate(db, { dryRun: false, now: t(3) })), ["cifix", "merge:app", "merge:lib"]);
  assert.deepEqual([...(await loadTrips(db)).keys()], ["outside-surge"]);
  assert.equal((await loadTrip(db, "merge:lib"))?.clearedBy, "migration");
});
