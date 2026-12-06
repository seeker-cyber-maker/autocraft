// The scheduler's leader pass bands build priorities: a red main's gate builds above the merge path's above the rest, all above
// pr-build, warm and nightly (which it leaves alone); AutoCraft CI on main and on merge-path PRs with the train's builds, above
// band-1 gate builds, and no CI run behind unapproved gate builds; only changed values written, and a statement count that does not
// grow with the builds.
import assert from "node:assert/strict";
import { test } from "node:test";
import { connectDb, type Db } from "./helpers/raw-db.ts";
import { PASS_ROUND_TRIPS, schedPass } from "../src/sched/pass.ts";
import { BUILD_BAND_SPAN, TRAIN_PRIORITY } from "../src/sched/score.ts";

const NOW = Date.parse("2026-12-04T12:00:00Z");
const T = new Date(NOW - 10 * 60_000).toISOString();

/** An item with a running fix task in a live session, its job and a queued gate build. */
async function seedItem(db: Db, number: number, item: Record<string, unknown>): Promise<{ job: number }> {
  const { k } = db;
  await db.run(k.insertInto("item_state").values({ repo: "app", number, kind: "pr", state: "working", weight: 5, updated_at: T, started_by: "mira", started_at: T, started_via: "github", ...item } as never));
  const s = await db.get(k.insertInto("item_sessions").values({ repo: "app", number, form: "push", state: "live", started_at: T }).returning("id"));
  const t = await db.get(k.insertInto("tasks").values({ repo: "app", number, kind: "fix", pushes: 1, state: "running", created_at: T, session_id: Number(s!.id) }).returning("id"));
  const j = await db.get(k.insertInto("jobs").values({ step: "task", params: JSON.stringify({ number, task: Number(t!.id) }), requested_by: "pipeline", requested_at: T, state: "running" }).returning("id"));
  const job = Number(j!.id);
  await db.run(k.insertInto("build_tasks").values({ job_id: job, step: "gate-lint", repo: "app", number, head_sha: "h", requires: "{}", priority: 0, plan: "[]", state: "queued", queued_at: T }));
  return { job };
}

async function addCi(db: Db, number: number | null, n = 1): Promise<void> {
  const rows = Array.from({ length: n }, () => ({ step: "autocraft-ci", repo: "app", number, head_sha: "h", requires: "{}", priority: 0, plan: "[]", state: "queued", queued_at: T }));
  for (let i = 0; i < rows.length; i += 200) await db.run(db.k.insertInto("build_tasks").values(rows.slice(i, i + 200)));
}

test("one pass bands a red main's builds over the merge path over the rest, puts CI with the train, leaves negative priorities alone, and rewrites nothing unchanged", async () => {
  const db = await connectDb(":memory:");
  const red = await seedItem(db, 1, { goal: "merge", approved_by: "mira", approved_at: T, approved_via: "github", red_main: "[]" });
  const merge = await seedItem(db, 2, { goal: "merge", approved_by: "mira", approved_at: T, approved_via: "github" });
  const rest = await seedItem(db, 3, { goal: "review" });
  for (const [step, priority] of [["pr-build", -5], ["warm", -10], ["nightly", -20]] as const) {
    await db.run(db.k.insertInto("build_tasks").values({ step, repo: "app", head_sha: "h", requires: "{}", priority, plan: "[]", state: "queued", queued_at: T }));
  }
  for (const number of [null, 2, 3]) await addCi(db, number);

  const first = await schedPass(db, NOW);
  assert.ok(first.written > 0);
  const builds = await db.all(db.k.selectFrom("build_tasks").select(["job_id", "step", "number", "priority"]));
  const gate = new Map(builds.filter((b) => b.job_id !== null).map((b) => [Number(b.job_id), Number(b.priority)]));
  assert.ok(gate.get(red.job)! > gate.get(merge.job)! && gate.get(merge.job)! > gate.get(rest.job)!, JSON.stringify([...gate]));
  assert.ok(gate.get(rest.job)! >= 0, "every gate build stays above pr-build, warm and nightly");
  assert.ok(gate.get(merge.job)! < TRAIN_PRIORITY, "the train's builds go before band-1 gate builds");
  const ci = new Map(builds.filter((b) => b.step === "autocraft-ci").map((b) => [b.number === null ? "main" : Number(b.number), Number(b.priority)]));
  assert.equal(ci.get("main"), TRAIN_PRIORITY, "CI on main tells whether main is red");
  assert.equal(ci.get(2), TRAIN_PRIORITY, "CI on a PR on the merge path");
  assert.ok(ci.get(3)! >= BUILD_BAND_SPAN && ci.get(3)! > gate.get(rest.job)!, "CI never waits behind gate builds of work nobody approved");
  assert.deepEqual(builds.filter((b) => b.job_id === null && b.step !== "autocraft-ci").map((b) => [b.step, Number(b.priority)]), [["pr-build", -5], ["warm", -10], ["nightly", -20]]);

  const again = await schedPass(db, NOW);
  assert.equal(again.written, 0, "nothing changed, nothing written");
  assert.deepEqual([...again.scores.keys()].sort(), [...first.scores.keys()].sort());
});

test("a gate build its item waits on alone goes before the other gate builds of its band, still below the train's builds", async () => {
  const db = await connectDb(":memory:");
  const approved = { goal: "merge", approved_by: "mira", approved_at: T, approved_via: "github" };
  const ready = await seedItem(db, 1, approved);
  const twoBuilds = await seedItem(db, 2, approved);
  await db.run(db.k.insertInto("build_tasks").values({ job_id: twoBuilds.job, step: "gate-lint", repo: "app", number: 2, head_sha: "h", requires: "{}", priority: 0, plan: "[]", state: "queued", queued_at: T }));
  const twoTasks = await seedItem(db, 3, approved);
  await db.run(db.k.insertInto("tasks").values({ repo: "app", number: 3, kind: "review", pushes: 0, state: "queued", created_at: T }));

  await schedPass(db, NOW);
  const builds = await db.all(db.k.selectFrom("build_tasks").select(["job_id", "priority"]).where("job_id", "is not", null));
  const of = (job: number) => Math.max(...builds.filter((b) => Number(b.job_id) === job).map((b) => Number(b.priority)));
  assert.ok(of(ready.job) > of(twoBuilds.job), "another queued build of the same task: the item waits on more than this one");
  assert.ok(of(ready.job) > of(twoTasks.job), "another live task of the item: the item waits on more than this build");
  assert.ok(Math.min(of(twoBuilds.job), of(twoTasks.job)) >= BUILD_BAND_SPAN, "all in the same band");
  assert.ok(of(ready.job) < TRAIN_PRIORITY);
});

test("a pass over a thousand queued builds takes no more statements than over a few, within its round trips", async () => {
  const db = await connectDb(":memory:");
  await seedItem(db, 1, { goal: "review" });
  await schedPass(db, NOW);
  const small = await schedPass(db, NOW + 60_000);
  await addCi(db, 1, 1000);
  const big = await schedPass(db, NOW + 120_000);
  assert.ok(big.written >= 1000);
  assert.ok(big.statements <= small.statements + 1, `${big.statements} statements against ${small.statements}`);
  assert.ok(big.roundTrips <= PASS_ROUND_TRIPS, `${big.roundTrips} round trips`);
});
