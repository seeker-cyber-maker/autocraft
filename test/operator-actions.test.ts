import { test } from "node:test";
import assert from "node:assert/strict";
import { connectDb } from "./helpers/raw-db.ts";
import { batchAgain } from "../src/operator-actions.ts";
import { loadEjectionsAt, loadReleasedHeads, recordEjections } from "../src/data/merge/index.ts";
import { optionalChecks, optionalChecksOf, seenChecks, setOptionalCheck } from "../src/optional-checks.ts";
import { putRepos } from "./helpers/repos.ts";

const t = "2026-11-01T00:00:00.000Z";

async function world() {
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app", visibility: "public" });
  await db.run(db.k.insertInto("tracked_repos").values({ name: "app", added_by: "op", added_at: t, pipeline: 1 }));
  await db.run(db.k.insertInto("items").values([
    { repo: "app", number: 1, kind: "pr", state: "OPEN", title: "PR", head_oid: "h1", updated_at: t },
    { repo: "app", number: 2, kind: "issue", state: "OPEN", title: "Issue" },
  ]));
  return db;
}

test("optional checks are kept per repo, only for tracked repos, and listed from recent check results", async () => {
  const db = await world();
  assert.equal(await setOptionalCheck(db, "op", "app", " Sonar ", true), true);
  assert.equal(await setOptionalCheck(db, "op", "app", "Sonar", true), false);
  await assert.rejects(() => setOptionalCheck(db, "op", "other", "Sonar", true), /not tracked/);
  assert.deepEqual(await optionalChecks(db, "app"), ["Sonar"]);
  assert.deepEqual((await optionalChecksOf(db))("app"), ["Sonar"]);
  assert.deepEqual((await optionalChecksOf(db))("other"), []);
  await db.run(db.k.insertInto("pr_checks").values({ repo: "app", number: 1, head_oid: "h1", overall: "failure", checks: JSON.stringify([{ name: "build" }, { name: "Sonar" }]), fetched_at: t }));
  await db.run(db.k.insertInto("main_ci").values({ repo: "app", head_sha: "m", branch: "main", state: "success", failing: "[]", checks: JSON.stringify([{ name: "lint" }]), first_seen_at: t, state_changed_at: t, updated_at: t }));
  assert.deepEqual(await seenChecks(db, "app"), ["Sonar", "build", "lint"]);
  assert.equal(await setOptionalCheck(db, "op", "app", "Sonar", false), true);
  assert.deepEqual(await optionalChecks(db, "app"), []);
});

test("an optional check may be a workflow prefix ending in *, never a bare *, and the seen checks offer each workflow's prefix", async () => {
  const db = await world();
  await assert.rejects(() => setOptionalCheck(db, "op", "app", " * ", true), /every check/);
  await db.run(db.k.insertInto("pr_checks").values({ repo: "app", number: 1, head_oid: "h1", overall: "failure", checks: JSON.stringify([{ name: "sonarcloud / SonarCloud Scan" }, { name: "build" }]), fetched_at: t }));
  const seen = await seenChecks(db, "app");
  assert.ok(seen.includes("sonarcloud / *"), "the workflow's prefix is offered");
  assert.ok(seen.includes("sonarcloud / SonarCloud Scan") && seen.includes("build"), "next to the names seen");
  assert.equal(seen.filter((n) => n === "sonarcloud / *").length, 1);
  assert.equal(await setOptionalCheck(db, "op", "app", "sonarcloud / *", true), true);
  assert.deepEqual(await optionalChecks(db, "app"), ["sonarcloud / *"]);
});

test("a PR held by a merge-car ejection at its current head is released by setting that ejection aside", async () => {
  const db = await world();
  await recordEjections(db, [{ repo: "app", number: 1, head: "h1", car: 7, at: t, source: "split", reason: "it failed alone" }]);
  const held = async () => {
    const at = await loadEjectionsAt(db, [{ repo: "app", number: 1, head: "h1" }]);
    const released = await loadReleasedHeads(db, [{ repo: "app", number: 1 }]);
    return at.has("app#1@h1") && !released.has("app#1@h1");
  };
  assert.equal(await held(), true);
  await batchAgain(db, "op", "app", 1);
  assert.equal(await held(), false);
});
