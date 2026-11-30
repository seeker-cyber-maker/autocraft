// The merge adapter over the item core's queue (src/merge/adapter.ts): a PR with fresh CI merges at once and joins no batch, and the
// stale ones share one batch, whose CI runs once for all of them. GitHub and git are faked (test/world-db.ts), and so is the freshness
// rule the reducer reads when a pass's own checks reading is emitted to it.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { runQueue } from "../src/merge/adapter.ts";
import type { MergeAdapter, MergeEvent } from "../src/merge/adapter.ts";
import { effectsStep } from "../src/runner/core-steps.ts";
import { AUTO_RULE, type FailingTest } from "../src/item/contract.ts";
import { installFactsDeps, loadFacts } from "../src/item/facts.ts";
import { next } from "../src/item/next.ts";
import { releaseFailedBatch } from "../src/data/merge/index.ts";
import { addResolution } from "../src/data/landing/index.ts";
import { CHECK, T0, T1, world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => { current?.close(); installFactsDeps({}); });

/**
 * Tracked repo "app" with open green PRs, each queued by next() at its head and holding the facts that keep it there: it targets
 * the default branch, its head is accepted and a final review read it. A pass's own checks reading reaches the reducer, which runs
 * next() again. `fresh`: the PRs whose CI the freshness rule finds fresh, the others stale; `direct`: those next() queued to merge
 * directly (the fresh ones unless given), the others for the next batch. The item core is on unless `on` is false.
 */
async function setup(numbers: number[], o: { on?: boolean; fresh?: number[]; direct?: number[] } = {}) {
  const w = (current = await (await world()).repo());
  const fresh = new Set(o.fresh ?? []);
  const direct = new Set(o.direct ?? fresh);
  installFactsDeps({ freshness: async (_repo, n) => (fresh.has(n) ? { fresh: true } : { fresh: false, why: "main moved" }), sensitive: async () => [] });
  for (const n of numbers) {
    await w.pr(n);
    await w.db.prepare("UPDATE items SET base_ref = 'main' WHERE repo = 'app' AND number = ?").run(n);
    await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, accepted_head, wait_kind, wait_ref, wait_since, merge_head, merge_mode, merge_queued_at, updated_at)
      VALUES ('app', ?, 'pr', 'waiting', 'merge', ?, ?, ?, 'ci', 'queue:app', ?, ?, ?, ?, ?)`).run(n, AUTO_RULE, T0, `sha${n}`, T0, `sha${n}`, direct.has(n) ? "direct" : "batch", T0, T0);
    await w.db.prepare(`INSERT INTO tasks (repo, number, kind, scope, pushes, trigger, head_at_start, state, outcome, created_at, ended_at)
      VALUES ('app', ?, 'review', 'final', 0, '{}', ?, 'done', 'replied', ?, ?)`).run(n, `sha${n}`, T0, T0);
  }
  if (o.on ?? true) await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();
  return w;
}

const JOB = { id: 1, resumes: 0 };

const of = <K extends MergeEvent["kind"]>(events: MergeEvent[], kind: K) => events.filter((e): e is Extract<MergeEvent, { kind: K }> => e.kind === kind);

test("fresh merges directly, two stale PRs share one batch", async () => {
  const w = await setup([1, 2, 3], { fresh: [1] });
  // Each event as it is applied, with the merge writes made by then.
  const applied: { e: MergeEvent; merges: number }[] = [];
  const apply = async (e: MergeEvent) => { applied.push({ e, merges: w.gh.writesOf("merge").length }); };
  const pass = await runQueue(w.db, "app", JOB, { merge: w.gh.mergeDeps(), batch: w.gh.batchDeps(), log: () => {}, apply });
  assert.deepEqual(pass.events, [], "with apply every event goes through it");
  const events = applied.map((a) => a.e);

  assert.deepEqual(w.gh.writesOf("merge").filter((m) => m.number < 900).map((m) => m.number), [1], "only the fresh PR is merged on its own");
  assert.deepEqual(of(events, "merged").map((e) => e.item.number), [1]);
  const started = applied.find((a) => a.e.kind === "merge-started" && a.e.item.number === 1 && a.e.call.by === "job");
  assert.equal(started?.merges, 0, "its merge call is applied as started before the merge is made");

  const joined = of(events, "joined-batch");
  assert.deepEqual(joined.map((e) => e.item.number).sort(), [2, 3], "both stale PRs join a batch, the fresh one none");
  assert.equal(new Set(joined.map((e) => e.batch)).size, 1, "the two stale PRs share one batch");
  assert.ok(pass.batches.some((b) => b.batch === joined[0]!.batch && b.change === "formed"));
});

test("a PR next() moved to the next batch after the effects job read the queue is batched, not merged on its earlier mode", async () => {
  const w = await setup([4], { fresh: [4] });
  const merge: MergeAdapter = {
    run: async (db, repo, job, apply) => {
      // Between the effects job's read of the repos and the pass's lease, next() queues the PR again at the same head, now stale.
      await w.db.prepare("UPDATE item_state SET merge_mode = 'batch' WHERE repo = 'app' AND number = 4").run();
      return await runQueue(db, repo, job, { merge: w.gh.mergeDeps(), batch: w.gh.batchDeps(), log: () => {}, ...(apply ? { apply } : {}) });
    },
  };
  await effectsStep(w.db, T1, { querier: null, send: async () => ({ ok: true, result: null }), merge });
  assert.ok(!w.gh.writesOf("merge").some((m) => m.number === 4), "the PR is not merged directly");
  assert.equal(w.gh.writesOf("pr").length, 1, "a batch PR is opened for it");
});

test("with the item core off nothing merges", async () => {
  const w = await setup([1, 2], { on: false, fresh: [1] });
  const pass = await runQueue(w.db, "app", JOB, { merge: w.gh.mergeDeps(), batch: w.gh.batchDeps(), log: () => {} });
  assert.deepEqual(w.gh.writes, [], "nothing reaches GitHub");
  assert.deepEqual(pass, { events: [], batches: [] });
});


/** The repo's one active batch: its PR and tip. */
const openCar = async (w: World) => (await w.rows("SELECT pr_number, commit_sha, base_sha FROM merge_batches WHERE state = 'open'"))[0] as { pr_number: number; commit_sha: string; base_sha: string };

test("a red-main PR's car whose CI fails only its targets fails, though main fails them too", async () => {
  for (const redMain of [[{ id: "parser::empty", check: CHECK }], null]) {
    const w = await setup([5]);
    // The row as next() writes it for a red-main PR, before each pass: the facts here do not make #5 one, so a reducer run between
    // the passes writes it back as an ordinary PR.
    const asNext = () => w.db.prepare("UPDATE item_state SET red_main = ? WHERE repo = 'app' AND number = 5").run(redMain && JSON.stringify(redMain));
    const deps = { merge: w.gh.mergeDeps(), batch: w.gh.batchDeps(), log: () => {} };
    await asNext();
    await runQueue(w.db, "app", JOB, deps);
    const car = await openCar(w);
    // The car's CI fails the check that fails on the default branch at its base, and the comparison found nothing new.
    w.gh.live(car.pr_number, { ci: "failure" });
    await w.db.prepare(`INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, first_seen_at, state_changed_at, updated_at) VALUES ('app', ?, 'main', 'red', ?, ?, ?, ?, ?)`)
      .run(car.base_sha, JSON.stringify([{ name: CHECK }]), JSON.stringify([{ name: CHECK, state: "failure" }]), T0, T0, T0);
    // The car's log and main's at its base name the same failing test.
    const keys = JSON.stringify({ [CHECK]: { steps: [{ step: "test", keys: ["test parser::empty"], targets: [], crash: false }], tests: ["parser::empty"], summary: null, bad: null, runId: null } });
    for (const [table, sha] of [["main_ci_failures", car.base_sha], ["pr_head_failures", car.commit_sha]] as const)
      await w.db.prepare(`INSERT INTO ${table} (repo, head_sha, state, keys, reason, read_at) VALUES ('app', ?, 'read', ?, NULL, ?)`).run(sha, keys, T1);
    await asNext();
    const pass = await runQueue(w.db, "app", JOB, deps);
    const failed = of(pass.events, "failed-alone");
    if (redMain) {
      assert.ok(!w.gh.writesOf("merge").some((m) => m.number === car.pr_number), "the red-main car does not merge while its targets fail");
      assert.deepEqual(failed.map((e) => e.item.number), [5], "the red-main PR fails alone, to its CI fix");
      assert.ok(failed[0]!.failing.some((t) => t.check === CHECK), "naming what fails");
    } else assert.deepEqual(failed, [], "another PR's failure only where main fails is main's, not its own");
    w.close();
  }
});

test("a batch whose PR a person closed holds its members instead of rebuilding them", async () => {
  const w = await setup([2, 3]);
  const deps = { merge: w.gh.mergeDeps(), batch: w.gh.batchDeps(), log: () => {} };
  await runQueue(w.db, "app", JOB, deps);
  const car = await openCar(w);
  w.gh.live(car.pr_number, { state: "CLOSED" });
  const pass = await runQueue(w.db, "app", JOB, deps);

  assert.equal(w.gh.writesOf("pr").length, 1, "no new batch PR is opened for the same members");
  assert.deepEqual(of(pass.events, "joined-batch"), []);
  const refused = of(pass.events, "refused");
  assert.deepEqual(refused.map((e) => e.item.number).sort(), [2, 3]);
  assert.ok(refused.every((e) => !e.canClear && e.reason.includes(`#${car.pr_number}`)), "each asks a person, naming the batch PR");
});

/**
 * Batch deps whose default branch moves to MOVED when a batch PR merges. Main's change since MAIN touches `paths.main` and every car's
 * change `paths.car`: both the repo's root files by default, so a car built on MAIN is stale on MOVED by the freshness rule
 * (src/merge/fresh.ts); in different top-level directories the rule alone finds it fresh.
 */
function movingMain(w: World, paths = { main: "README.md", car: "README.md" }) {
  const MAIN = "a".repeat(40), MOVED = "c".repeat(40);
  const base = w.gh.batchDeps({ cars: { ci: "pending" } });
  let main = MAIN;
  const deps: typeof base = {
    ...base,
    mainHead: async () => main,
    run: async (cmd, args) => {
      const r = await base.run(cmd, args);
      if (r.code === 0 && Number(args[1]) >= 900) main = MOVED;
      return r;
    },
    exec: async (cmd, args, opts) => {
      const a = [...args];
      while (cmd === "git" && a[0] === "-c") a.splice(0, 2);
      if (cmd === "git" && a[0] === "rev-parse" && a[1] === "refs/batch/main") return { code: 0, stdout: `${main}\n`, stderr: "" };
      if (cmd === "git" && a[0] === "merge-base") return { code: 0, stdout: `${MAIN}\n`, stderr: "" };
      if (cmd === "git" && a[0] === "diff-tree") return { code: 0, stdout: `:100644 100644 1111111 2222222 M\0${a.includes(MOVED) ? paths.main : paths.car}\0`, stderr: "" };
      if (cmd === "git" && a[0] === "ls-tree") return { code: 0, stdout: "", stderr: "" };
      return base.exec(cmd, args, opts);
    },
  };
  return { deps, MAIN, MOVED };
}

/** The car's CI fails CHECK on a green default branch, and its log is read: one failing test, a new one. */
async function redCar(w: World, car: { pr_number: number; commit_sha: string; base_sha: string }) {
  w.gh.live(car.pr_number, { ci: "failure" });
  await w.db.prepare(`INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, first_seen_at, state_changed_at, updated_at) VALUES ('app', ?, 'main', 'green', '[]', '[]', ?, ?, ?)`)
    .run(car.base_sha, T0, T0, T0);
  const keys = JSON.stringify({ [CHECK]: { steps: [{ step: "test", keys: ["test greet::hi"], targets: [], crash: false }], tests: ["greet::hi"], summary: null, bad: null, runId: null } });
  await w.db.prepare("INSERT INTO pr_head_failures (repo, head_sha, state, keys, reason, read_at) VALUES ('app', ?, 'read', ?, NULL, ?)").run(car.commit_sha, keys, T1);
}

const batchRows = async (w: World) => (await w.rows("SELECT b.id, b.state, b.pr_number, b.base_sha, b.side, GROUP_CONCAT(bp.number) AS members FROM merge_batches b JOIN merge_batch_prs bp ON bp.batch_id = b.id GROUP BY b.id ORDER BY b.id")) as
  { id: number; state: string; pr_number: number | null; base_sha: string; side: number; members: string }[];

for (const [name, paths] of [["the same root files", undefined], ["different top-level directories", { main: "docs/README.md", car: "scripts/check.sh" }]] as const)
test(`split halves never land a combination CI did not run: the half the other half's landing moved main under is rebuilt on the new head first (${name})`, async () => {
  const w = await setup([2, 3]);
  const m = movingMain(w, paths);
  const deps = { merge: w.gh.mergeDeps(), batch: m.deps, log: () => {} };
  await runQueue(w.db, "app", JOB, deps);
  await redCar(w, await openCar(w));
  await runQueue(w.db, "app", JOB, deps);
  const halves = (await batchRows(w)).filter((b) => b.state === "open");
  assert.deepEqual(halves.map((b) => b.members), ["2", "3"], "the red car is split in two halves");
  assert.ok(halves.every((b) => b.base_sha === m.MAIN && b.side === 1), "both built beside the train on the failed car's base");

  for (const h of halves) w.gh.live(h.pr_number!, { ci: "success" });
  await runQueue(w.db, "app", JOB, deps);
  const merged = () => w.gh.writesOf("merge").map((x) => x.number);
  assert.ok(merged().includes(halves[0]!.pr_number!), "the first half lands");
  assert.ok(!merged().includes(halves[1]!.pr_number!), "the second half's CI ran on the old head: it does not land");
  const rebuilt = (await batchRows(w)).filter((b) => b.state === "open");
  assert.equal(rebuilt.length, 1);
  assert.equal(rebuilt[0]!.members, "3");
  assert.equal(rebuilt[0]!.base_sha, m.MOVED, "it is rebuilt on the head the first half made, so its CI runs again there");

  w.gh.live(rebuilt[0]!.pr_number!, { ci: "success" });
  // The first half's member merged: the reducer took it out of the queue.
  await w.db.prepare("UPDATE item_state SET merge_head = NULL, merge_mode = NULL, merge_queued_at = NULL WHERE repo = 'app' AND number = 2").run();
  await runQueue(w.db, "app", JOB, deps);
  assert.ok(merged().includes(rebuilt[0]!.pr_number!), "the rebuilt half lands on its fresh CI");
});

test("a PR that failed alone in a batch goes to its CI fix: no new batch takes it in the same pass", async () => {
  const w = await setup([5]);
  const deps = { merge: w.gh.mergeDeps(), batch: w.gh.batchDeps({ cars: { ci: "pending" } }), log: () => {} };
  await runQueue(w.db, "app", JOB, deps);
  await redCar(w, await openCar(w));
  const pass = await runQueue(w.db, "app", JOB, deps);
  assert.deepEqual(of(pass.events, "failed-alone").map((e) => e.item.number), [5]);
  assert.deepEqual(of(pass.events, "joined-batch"), [], "the queue's row at the same head is not batched again");
  assert.equal(w.gh.writesOf("pr").length, 1, "no second one-PR batch is opened");
  assert.deepEqual((await batchRows(w)).filter((b) => b.state !== "failed"), []);
});

test("a PR whose batch failed with it alone never merges directly on its own older CI, also once that batch is set aside", async () => {
  const w = await setup([7], { fresh: [7], direct: [] });
  const deps = { merge: w.gh.mergeDeps(), batch: w.gh.batchDeps({ cars: { ci: "pending" } }), log: () => {} };
  await runQueue(w.db, "app", JOB, deps);
  await redCar(w, await openCar(w));
  await runQueue(w.db, "app", JOB, deps);
  const failed = (await w.rows("SELECT id FROM merge_batches WHERE state = 'failed'"))[0] as { id: number };
  const item = { repo: "app", number: 7 };
  // Its CI fix found nothing of the PR's to fix: the core sets the failed batch aside, so the queue tests the PR again.
  assert.ok(await releaseFailedBatch(w.db, "core", { ...item, head: "sha7" }, failed.id, "the CI fix found nothing to fix"));
  // A PR number no other test uses: the freshness answers are cached by PR, head and default-branch head.
  const f = await loadFacts(w.db, item, T1);
  assert.ok(f?.kind === "pr" && f.merge.failedAlone === null, "the batch no longer holds it");
  const n = next(f!);
  assert.ok(n.type === "merge" && n.mode === "batch", `the batch that failed it tested it on a newer default branch than its own CI: ${JSON.stringify(n)}`);
});

test("in a repo with no CI a batch PR without checks lands only once AutoCraft's build and test of its tip passed", async () => {
  const w = await setup([2, 3]);
  const deps = { merge: w.gh.mergeDeps(), batch: w.gh.batchDeps({ cars: { ci: "none" } }), log: () => {} };
  // No PR of the repo ever reported a check.
  for (const n of [2, 3]) w.gh.live(n, { ci: "none" });
  await w.db.prepare("UPDATE pr_checks SET overall = 'none', checks = '[]' WHERE repo = 'app'").run();
  await runQueue(w.db, "app", JOB, deps);
  const car = await openCar(w);
  await runQueue(w.db, "app", JOB, deps);
  const merged = () => w.gh.writesOf("merge").map((m) => m.number);
  assert.ok(!merged().includes(car.pr_number), "its members' own builds never ran on the combined tree: it does not land");
  const { task_id } = (await w.rows("SELECT task_id FROM merge_batches WHERE state = 'open'"))[0] as { task_id: number };
  const task = (await w.rows("SELECT head_sha, plan FROM build_tasks WHERE id = ?", task_id))[0] as { head_sha: string; plan: string };
  assert.equal(task.head_sha, car.commit_sha, "the build runs on the batch tip");

  const results = (JSON.parse(task.plan) as { name: string }[]).map((st) => ({ step: st.name, exitCode: 0, timedOut: false, durationMs: 1 }));
  await w.db.prepare("UPDATE build_tasks SET state = 'done', results = ?, ended_at = ? WHERE id = ?").run(JSON.stringify(results), T1, task_id);
  await runQueue(w.db, "app", JOB, deps);
  assert.ok(merged().includes(car.pr_number), "it lands once that build passed");
});

test("a fork PR whose conflict AutoCraft resolved on its own side joins a batch with the resolved tree and its head as parent; a resolution that no longer merges with the default branch goes back to be made again", async () => {
  const w = await setup([5, 6]);
  const MAIN = "a".repeat(40), r5 = "e".repeat(40), r6 = "f".repeat(40);
  for (const [n, commit] of [[5, r5], [6, r6]] as const) {
    await addResolution(w.db, { repo: "app", number: n, head: `sha${n}` }, { commit, base: MAIN, taskId: null, at: T0 });
  }
  const base = w.gh.batchDeps();
  const made: string[][] = [];
  const exec: typeof base.exec = async (cmd, args, opts) => {
    const a = [...args];
    while (a[0] === "-c") a.splice(0, 2);
    // Both heads conflict with the default branch; #5's resolution merges with it, #6's no longer does (the branch moved on).
    if (cmd === "git" && a[0] === "merge-tree" && ["sha5", "sha6", r6].includes(a.at(-1)!)) return { code: 1, stdout: "", stderr: "" };
    if (cmd === "git" && a[0] === "commit-tree") made.push(a);
    return await base.exec(cmd, args, opts);
  };
  const events: MergeEvent[] = [];
  await runQueue(w.db, "app", JOB, { merge: w.gh.mergeDeps(), batch: { ...base, exec }, log: () => {}, apply: async (e) => { events.push(e); } });

  assert.deepEqual(of(events, "joined-batch").map((e) => e.item.number), [5]);
  const merge = made.find((a) => a.includes("sha5"))!;
  assert.equal(merge[1], `tree-${r5}`, "the merge commit takes the resolved tree");
  assert.deepEqual(merge.flatMap((x, i) => (x === "-p" ? [merge[i + 1]] : [])), [MAIN, "sha5"], "and keeps the PR's head as its parent, so the PR's own commits land");
  const back = of(events, "refused").filter((e) => e.item.number === 6);
  assert.equal(back.length, 1);
  assert.deepEqual(back[0]!.conflict, { main: MAIN, commit: r6 }, "the core is told the resolution does not merge with the default branch there");
});

test("a resolution the batch cannot fetch for a passing reason leaves the PR out of this pass; only one GitHub shows gone is made again", async () => {
  const w = await setup([5, 6]);
  const MAIN = "a".repeat(40), r5 = "e".repeat(40), r6 = "f".repeat(40);
  for (const [n, commit] of [[5, r5], [6, r6]] as const) {
    const resolution = { commit, base: MAIN, remote: "storytold/app", branch: `autocraft/resolved-${n}` };
    await addResolution(w.db, { repo: "app", number: n, head: `sha${n}` }, { ...resolution, taskId: null, at: T0 });
  }
  const base = w.gh.batchDeps();
  const exec: typeof base.exec = async (cmd, args, opts) => {
    const a = [...args];
    while (a[0] === "-c") a.splice(0, 2);
    if (cmd === "git" && a[0] === "merge-tree" && ["sha5", "sha6"].includes(a.at(-1)!)) return { code: 1, stdout: "", stderr: "" };
    // Neither resolution is in the cache (a new clone after a deploy).
    if (cmd === "git" && a[0] === "cat-file" && [r5, r6].some((r) => a.some((x) => x.startsWith(r)))) return { code: 1, stdout: "", stderr: "" };
    // #5's fetch fails on the network while its branch still holds it; #6's is no longer on GitHub.
    if (cmd === "git" && a[0] === "fetch" && a.at(-1) === r5) return { code: 128, stdout: "", stderr: "fatal: unable to access: Could not resolve host: github.com" };
    if (cmd === "git" && a[0] === "fetch" && a.at(-1) === r6) return { code: 128, stdout: "", stderr: `fatal: remote error: upload-pack: not our ref ${r6}` };
    if (cmd === "git" && a[0] === "ls-remote") return { code: 0, stdout: `${r5}\trefs/heads/autocraft/resolved-5\n`, stderr: "" };
    return await base.exec(cmd, args, opts);
  };
  const events: MergeEvent[] = [];
  await runQueue(w.db, "app", JOB, { merge: w.gh.mergeDeps(), batch: { ...base, exec }, log: () => {}, apply: async (e) => { events.push(e); } });

  assert.equal(of(events, "joined-batch").length, 0);
  assert.deepEqual(of(events, "refused").map((e) => e.item.number), [6], "a fetch that failed on the network makes nothing again");
  assert.deepEqual(of(events, "refused")[0]!.conflict, { main: MAIN, commit: r6 }, "the core is told which resolution is gone");
});
