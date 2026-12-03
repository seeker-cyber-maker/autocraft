// The labels stage is queued only for a repo with an item due for labels. Its idle hold compares global topic counters, which move
// with any change on any repo, so without this a repo with nothing to label got a new idle job after every unrelated change.
import assert from "node:assert/strict";
import { test } from "node:test";
import { detectAutopilot, LANES } from "../src/runner/autopilot.ts";
import { T0, world } from "./world-db.ts";

test("labels-apply is not queued for a repo with no item due for labels, whatever other topics do", async () => {
  const w = await (await world()).repo();
  // An open issue without a classification: nothing to label.
  await w.db.prepare("INSERT INTO items (repo, number, kind, state, title, body, author, created_at, updated_at) VALUES ('app', 1, 'issue', 'OPEN', 'A', 'b', 'someone', ?, ?)").run(T0, T0);
  const lanes = LANES.filter((l) => l.name === "labels");
  assert.deepEqual((await detectAutopilot(w.db, { lanes })).proposals, []);

  // An input topic labelling does not read moves.
  const before = await w.db.seqs(["checks"]);
  await w.db.prepare(`INSERT INTO pr_checks (repo, number, head_oid, state, is_draft, overall, checks, mergeable, maintainer_can_modify, fetched_at)
    VALUES ('app', 9, 'sha9', 'OPEN', 0, 'success', '[]', 'MERGEABLE', 1, ?)`).run(T0);
  assert.notDeepEqual(await w.db.seqs(["checks"]), before, "the unrelated topic moved");
  assert.deepEqual((await detectAutopilot(w.db, { lanes })).proposals, []);

  // An issue with a settled classification is due for its labels: the repo gets a job.
  await w.issue(2, { label: "bugfix" });
  assert.deepEqual((await detectAutopilot(w.db, { lanes })).proposals.map((p) => [p.step, p.params.repo]), [["labels-apply", "app"]]);
});
