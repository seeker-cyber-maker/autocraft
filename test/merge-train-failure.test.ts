// Failure handling of the merge train (src/merge/train/failure.ts): a culprit leaves the train for good, a known flake is rerun only
// once, a K-split keeps the culprit in its first failing part, an ejection that did not remove the failure sends the PR back, and a
// car whose log names no PR goes to the model triage, whose verdict the train acts on while the cars above it are paused.
// The car CI is faked; the cars, ejections and events are real rows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadCars, loadEjections, loadTrain, openBurst, recordEjections, updateCars } from "../src/data/merge/train.ts";
import { insertTask, moveTask } from "../src/data/task/index.ts";
import type { Db } from "../src/db/index.ts";
import type { FailingTest } from "../src/item/contract.ts";
import type { BatchGit } from "../src/merge/batch-git.ts";
import type { MergeEvent } from "../src/merge/train/events.ts";
import { applyVerdict, decideFailure, handleFailures, splitParts, type RedFacts, type StartInput } from "../src/merge/train/failure.ts";
import { repinFailed } from "../src/merge/train/pass.ts";
import type { Car, CarCi, CarCiReading, CarMember, Params, PassCtx, Waiting } from "../src/merge/train/types.ts";
import { PAUSED_NOTE } from "../src/merge/train/ci.ts";
import type { CarTriage } from "../src/task/contract.ts";
import { loadOwners } from "../src/owners.ts";
import { testDatabase } from "./test-db.ts";

const REPO = "app";
const AT = "2026-12-01T10:00:00.000Z";
const LATER = "2026-12-01T10:20:00.000Z";
const PARAMS: Params = { repo: REPO, ciMs: 3_600_000, quietMs: 120_000, holdMs: 600_000, runs: 4, paceMs: 900_000, beta: 1, layer: 8, rate: 0.1 };

const member = (n: number): CarMember => ({ number: n, head: `head${n}`, resolved: false });
const waiting = (n: number): Waiting => ({ item: { repo: REPO, number: n }, head: `head${n}`, approver: null, queuedAt: AT, rank: {} as Waiting["rank"], redMain: null, resolution: null });
const failed = (at = AT): CarCiReading => ({ state: "failed", runs: [{ runId: 7, workflow: "ci", createdAt: AT, startedAt: AT, completedAt: at, conclusion: "failure", cancelled: false }], first: { runId: 7, job: "test", at }, at, ended: true });

type World = { ctx: PassCtx; events: MergeEvent[]; started: StartInput[]; reran: number[][]; failing: Map<string, FailingTest[]>; cancelled: number[] };

/** A pass context over `db` with a faked car CI; `start` opens the rebuilt cars as real rows, one car per layer. */
function worldOf(db: Db, queue: Waiting[]): World {
  const events: MergeEvent[] = [];
  const started: StartInput[] = [];
  const reran: number[][] = [];
  const failing = new Map<string, FailingTest[]>();
  const cancelled: number[] = [];
  const ci = {
    failing: async (car: Car) => failing.get(car.tip) ?? [],
    rerunFailed: async (_car: Car, ids: readonly number[]) => { reran.push([...ids]); return true; },
    cancel: async (car: Car) => { cancelled.push(car.id); },
    close: async () => {},
    start: async () => ({ ok: true, pr: { number: 900, url: "https://example.test/pr/900" }, fork: `org/${REPO}`, at: LATER }),
  } as unknown as CarCi;
  const git = { git: async () => ({ code: 1, stdout: "", stderr: "" }), keepCar: async () => {} } as unknown as BatchGit;
  const ctx: PassCtx = {
    db, repo: REPO, ci, git, params: PARAMS, queue, now: new Date(LATER), dryRun: false,
    deps: { exec: async () => ({ code: 1, stdout: "", stderr: "" }), querier: {} as PassCtx["deps"]["querier"], now: () => new Date(LATER), root: "", mainHead: async () => null },
    emit: async (e) => { events.push(e); },
    log: () => {},
  };
  return { ctx, events, started, reran, failing, cancelled };
}

/** A split's parts, recorded and opened as real rows, one car per part. */
const startInto = (w: World) => async (ctx: PassCtx, input: StartInput): Promise<Car[]> => {
  w.started.push(input);
  return openBurst(ctx.db, input.layers.map((l, i) => ({
    repo: REPO, base: input.base, tip: `part${i}`, below: input.below?.id ?? null, root: input.root, members: l.map((p) => ({ ...p, resolved: false })), splitOf: input.splitOf,
  })), ctx.now.toISOString(), "test");
};

/** The rebuild after an ejection with a car builder that merges every PR cleanly. */
const REBUILD = {
  who: { name: "bot", email: "bot@example.test" },
  build: async (_git: BatchGit, i: { base: string; prs: readonly { number: number; head: string }[] }) => ({
    tip: `${i.base}+${i.prs.map((p) => p.number).join("+")}`, merged: i.prs.map((p) => ({ ...p, commit: `m${p.number}`, resolved: false })), unresolved: [], later: [],
  }),
};

/** A migrated database; closing it drops it. */
async function migrated(): Promise<Db> {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  return Object.assign(db, { close: () => t.close() });
}

const noFacts = (over: Partial<RedFacts> = {}): RedFacts => ({ failing: [{ id: "test a", check: "ci" }], knownFlake: false, culprits: "none", belowRunning: false, wrong: [], above: [], ...over });

test("a culprit is ejected and never lands: it leaves the car and the cars above, and the rebuild leaves it out", async () => {
  const db = await migrated();
  try {
    const [red, above] = await openBurst(db, [
      { repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [member(1), member(2)], state: "open" },
      { repo: REPO, base: "tipA", tip: "tipB", below: null, root: "main1", members: [member(3)], state: "open" },
    ], AT, "test");
    // #2 is still in the queue snapshot when the pass ejects it.
    const w = worldOf(db, [waiting(1), waiting(2), waiting(3)]);
    const train = await loadTrain(db, REPO);
    const facts = noFacts({ culprits: [{ number: 2, head: "head2", car: red!.id, source: "trace", reason: "the error at src/a.rs:3 is in its commit" }] });
    const verdict = decideFailure(red!, failed(), facts, PARAMS);
    assert.equal(verdict.kind, "eject");
    const after = await applyVerdict(w.ctx, train, red!, failed(), facts, verdict, { start: startInto(w), rebuild: REBUILD });

    assert.ok(w.events.some((e) => e.kind === "ejected" && e.item.number === 2));
    assert.ok(!w.events.some((e) => e.kind === "left-car" && e.item.number === 2), "the culprit is not sent back to the queue");
    const inCars = after.cars.flatMap((c) => c.members.map((m) => m.number));
    assert.ok(!inCars.includes(2), "the culprit is in no car that can land");
    assert.ok(![red!.id, above!.id].some((id) => after.cars.some((c) => c.id === id)), "the red car and the car above it ended");
    for (const n of [1, 3]) assert.ok(inCars.includes(n), `#${n} is rebuilt`);
    const rows = await loadEjections(db, REPO);
    assert.deepEqual(rows.map((r) => [r.number, r.outcome]), [[2, null]]);
  } finally {
    await db.close();
  }
});

test("a known flake reruns the failed jobs once, and a second failure after the rerun is not rerun again", async () => {
  const db = await migrated();
  try {
    const [car] = await openBurst(db, [{ repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [member(1), member(2)], state: "open" }], AT, "test");
    const w = worldOf(db, [waiting(1), waiting(2)]);
    const facts = noFacts({ knownFlake: true });
    const first = decideFailure(car!, failed(), facts, PARAMS);
    assert.equal(first.kind, "rerun");
    const after = await applyVerdict(w.ctx, await loadTrain(db, REPO), car!, failed(), facts, first, { start: startInto(w) });
    assert.equal(w.reran.length, 1);
    const rerun = after.cars.find((c) => c.id === car!.id)!;
    // The old failure is the rerun's to replace: the car waits; a failure after the rerun gets no second rerun.
    assert.equal(decideFailure(rerun, failed(AT), facts, PARAMS).kind, "wait");
    const again = decideFailure(rerun, failed("2026-12-01T10:40:00.000Z"), facts, PARAMS);
    assert.notEqual(again.kind, "rerun");
  } finally {
    await db.close();
  }
});

test("a K-split keeps the culprit in the first failing part, and the parts below it hold no culprit", () => {
  for (let n = 2; n <= 12; n++) {
    const members = Array.from({ length: n }, (_, i) => member(i + 1));
    for (const k of [2, 3, 4]) {
      const parts = splitParts(members, k);
      assert.ok(parts.length <= k && parts.length >= Math.min(2, n));
      assert.deepEqual(parts.flat().map((m) => m.number), members.map((m) => m.number), "every member once, in order");
      for (const culprit of members) {
        // Stacked parts: part j holds every part up to it, so it fails when the culprit is at or below it.
        const firstFailing = parts.findIndex((_, j) => parts.slice(0, j + 1).flat().some((m) => m.number === culprit.number));
        assert.ok(parts[firstFailing]!.some((m) => m.number === culprit.number));
      }
    }
  }
  const car = { members: [member(1), member(2), member(3), member(4), member(5)], ciReruns: 0, ciRerunAt: null } as unknown as Car;
  const v = decideFailure(car, failed(), noFacts(), PARAMS);
  assert.equal(v.kind, "split");
});

test("an ejection that did not remove the failure sends the PR back to the queue and the rebuilt car splits", async () => {
  const db = await migrated();
  try {
    const [parent] = await openBurst(db, [{ repo: REPO, base: "main1", tip: "tipP", below: null, root: "main1", members: [member(1), member(2), member(3)], state: "open" }], AT, "test");
    await updateCars(db, REPO, [{ id: parent!.id, at: AT, set: { state: "failed" } }]);
    await recordEjections(db, [{ repo: REPO, number: 2, head: "head2", car: parent!.id, at: AT, source: "model", reason: "named by the model" }]);
    const [rebuilt] = await openBurst(db, [{ repo: REPO, base: "main1", tip: "tipC", below: null, root: "main1", members: [member(1), member(3)], parentId: parent!.id, state: "open" }], AT, "test");
    const w = worldOf(db, [waiting(1), waiting(3)]);
    w.failing.set("tipP", [{ id: "test a", check: "ci" }]);
    w.failing.set("tipC", [{ id: "test a", check: "ci" }]);

    await handleFailures(w.ctx, await loadTrain(db, REPO), new Map([[rebuilt!.id, failed()]]), { culprit: null, start: startInto(w), newFailuresOf: (ctx, _t, car) => ctx.ci.failing(car) });

    assert.ok(w.events.some((e) => e.kind === "left-car" && e.item.number === 2), "the ejected PR goes back to the queue");
    assert.deepEqual((await loadEjections(db, REPO)).map((r) => [r.number, r.outcome]), [[2, "wrong"]]);
    assert.ok(w.started.some((s) => s.splitOf === rebuilt!.id), "the rebuilt car is handled as having no culprit");
  } finally {
    await db.close();
  }
});

test("a car whose repin failed is rebuilt without the PRs that moved the pins, and a second failure for the same target asks on one of them", async () => {
  const db = await migrated();
  try {
    const plan = { targets: [{ ecosystem: "cargo", upstream: "libs", slug: "acme/libs", commit: "c".repeat(40), crates: ["libs"] }], movers: [1, 2] };
    for (const failures of [1, 2]) {
      const [car] = await openBurst(db, [{ repo: REPO, base: "main1", tip: `tip${failures}`, below: null, root: "main1", members: [member(1), member(2), member(3)], state: "checking" }], AT, "test");
      const w = worldOf(db, [waiting(1), waiting(2), waiting(3)]);
      const after = await repinFailed(w.ctx, await loadTrain(db, REPO), 0, car!, { kind: "failed", why: "its lockfile rebuild failed", plan, failures }, REBUILD);
      assert.deepEqual(after.cars.flatMap((c) => c.members.map((m) => m.number)), [3], "the car is rebuilt with the PR that moved no pin");
      for (const n of [1, 2]) {
        const left = w.events.find((e) => e.kind === "left-car" && e.item.number === n);
        assert.ok(left?.kind === "left-car" && left.reason.includes("its lockfile rebuild failed"), `#${n} goes back to the queue with the reason`);
      }
      const asked = w.events.filter((e) => e.kind === "refused" && e.repin);
      assert.deepEqual(asked.map((e) => e.item.number), failures >= 2 ? [1] : [], failures >= 2 ? "the second failure asks once" : "the first failure asks nothing");
      await updateCars(db, REPO, after.cars.map((c) => ({ id: c.id, at: LATER, set: { state: "superseded" } })));
    }
  } finally {
    await db.close();
  }
});

test("a failure every car shares, whose job passed on the commit the cars are built on, is the cars' own and waits for no main CI", async () => {
  const db = await migrated();
  try {
    const [low, high] = await openBurst(db, [
      { repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [member(1)], state: "open" },
      { repo: REPO, base: "tipA", tip: "tipB", below: null, root: "main1", members: [member(2)], state: "open" },
    ], AT, "test");
    loadOwners(() => ({ rows: [{ name: REPO, owner: "acme" }], home: null }));
    const w = worldOf(db, [waiting(1), waiting(2)]);
    // The log names no test, and the default branch commit ran the job on two runner labels, one still going.
    w.failing.set("tipA", [{ id: "check:gate / lint (ubuntu-24.04)", check: "gate / lint (ubuntu-24.04)" }]);
    w.failing.set("tipB", [{ id: "check:gate / lint (ubuntu-24.04)", check: "gate / lint (ubuntu-24.04)" }]);
    const rootChecks = [
      { name: "gate / lint (ubuntu-24.04)", status: "completed", conclusion: "success" },
      { name: "gate / lint (main-runners)", status: "in_progress", conclusion: null },
    ];
    w.ctx.deps.exec = async (_cmd: string, args: readonly string[]) => (args.some((a) => a.includes("acme/app/commits/main1/check-runs"))
      ? { code: 0, stdout: rootChecks.map((c) => JSON.stringify(c)).join("\n"), stderr: "" }
      : { code: 1, stdout: "", stderr: "" });
    const readings = new Map([[low!.id, failed()], [high!.id, failed()]]);
    const newFailuresOf = async (_ctx: PassCtx, _train: unknown, car: Car): Promise<FailingTest[]> => w.failing.get(car.tip) ?? [];
    await handleFailures(w.ctx, await loadTrain(db, REPO), readings, { culprit: null, start: startInto(w), rebuild: REBUILD, newFailuresOf });
    // The lowest car is handled as its own failure (a car of one reruns once), not sent to wait for the default branch's CI.
    assert.equal(w.reran.length, 1);
    assert.doesNotMatch((await loadTrain(db, REPO)).cars.find((c) => c.id === low!.id)?.summary ?? "", /outside the car/);
  } finally {
    await db.close();
  }
});

/**
 * A red car of #1 and #2 under a running car of #3, whose log names no PR; the core is faked as the reducer applies the triage ask
 * (it starts the ci-fix of the car on the last PR). `end` ends the triage task.
 */
async function triageWorld(dbs: Db[], tag: string) {
  const db = await migrated();
  dbs.push(db);
  loadOwners(() => ({ rows: [{ name: REPO, owner: "acme" }], home: null }));
  const m = (n: number): CarMember => ({ ...member(n), head: `head${n}${tag}` });
  const q = (n: number): Waiting => ({ ...waiting(n), head: `head${n}${tag}` });
  const [red, above] = await openBurst(db, [
    { repo: REPO, base: "main1", tip: `tip${tag}`, below: null, root: "main1", members: [m(1), m(2)], state: "open" },
    { repo: REPO, base: `tip${tag}`, tip: `top${tag}`, below: null, root: "main1", members: [m(3)], state: "open" },
  ], AT, "test");
  const w = worldOf(db, [q(1), q(2), q(3)]);
  w.failing.set(red!.tip, [{ id: "check:docs", check: "docs" }]);
  w.ctx.git = { ...w.ctx.git, git: async (args: string[]) => (args[0] === "rev-parse" ? { code: 0, stdout: "before2\n", stderr: "" } : { code: 1, stdout: "", stderr: "" }) } as unknown as BatchGit;
  const tasks: number[] = [];
  w.ctx.emit = async (e) => {
    w.events.push(e);
    if (e.kind !== "needs-car-fix") return;
    const t = await insertTask(db, { item: e.item, kind: "ci-fix", scope: null, pushes: true, instruction: null, trigger: { carFix: { car: e.car, tip: e.tip, base: e.base, prs: e.prs } }, requestedBy: null, headAtStart: e.head }, LATER);
    tasks.push(t.id);
  };
  const asked: number[] = [];
  const culprit = { ask: async () => { asked.push(1); return 1; }, read: async () => ({ state: "waiting" as const }) };
  // A log the trace names no PR in, which the culprit call could read.
  const readLog = async (_c: PassCtx, c: Car) => ({ head: c.tip, checks: [{ name: "docs", conclusion: "failure", runId: 7, steps: [{ job: "docs", step: "build", tail: "docs/scorecard.md is stale" }] }] });
  const o = { culprit, readLog, start: startInto(w), rebuild: REBUILD, newFailuresOf: async (_c: PassCtx, _t: unknown, c: Car) => w.failing.get(c.tip) ?? [] };
  const running: CarCiReading = { state: "pending", runs: [], first: null, at: LATER, ended: false };
  await handleFailures(w.ctx, await loadTrain(db, REPO), new Map([[red!.id, failed()], [above!.id, running]]), o);
  const end = (outcome: "pushed" | "nothing-to-do", carTriage: CarTriage) =>
    moveTask(db, tasks[0]!, ["queued"], { state: "done", at: LATER, outcome, result: { summary: carTriage.why, carTriage } });
  return { db, red: red!, above: above!, w, tasks, o, asked, end };
}

test("a red car whose log names no PR goes to the triage at once and pauses the cars above; a clear fix rebuilds it with no ejection, culprits are ejected with no culprit call", async () => {
  const dbs: Db[] = [];
  try {
    const fixed = await triageWorld(dbs, "a");
    const ask = fixed.w.events.find((e) => e.kind === "needs-car-fix");
    assert.ok(ask && ask.item.number === 2 && ask.base === "before2" && ask.prs.join() === "1,2", "the car's last PR gets the triage, with the car's PRs");
    assert.deepEqual(fixed.w.cancelled, [fixed.above.id], "the car above has its CI cancelled at once");
    assert.match((await loadCars(fixed.db, [fixed.above.id])).get(fixed.above.id)?.summary ?? "", new RegExp(PAUSED_NOTE));
    await fixed.end("pushed", { verdict: "fix", culprits: [], why: "the scorecard was stale", ran: "make docs: passed" });
    const after = await handleFailures(fixed.w.ctx, await loadTrain(fixed.db, REPO), new Map([[fixed.red.id, failed()], [fixed.above.id, failed()]]), fixed.o);
    assert.ok(after.cars.some((c) => c.parentId === fixed.red.id) && after.cars.some((c) => c.parentId === fixed.above.id), "the car and the car above are rebuilt with the fix");
    assert.ok(!fixed.w.events.some((e) => e.kind === "ejected") && !fixed.w.started.length && !fixed.asked.length, "nobody is ejected, nothing split, no culprit call");

    const blamed = await triageWorld(dbs, "b");
    await blamed.end("nothing-to-do", { verdict: "culprits", culprits: [1], why: "#1 breaks the docs build", ran: null });
    await handleFailures(blamed.w.ctx, await loadTrain(blamed.db, REPO), new Map([[blamed.red.id, failed()], [blamed.above.id, failed()]]), blamed.o);
    const out = blamed.w.events.find((e) => e.kind === "ejected");
    assert.ok(out && out.item.number === 1 && out.source === "triage", "the triage's culprit is ejected");
    assert.equal(blamed.asked.length, 0, "the culprit call is not asked once the triage answered");

    // A triage still running when the wait ends is cancelled, and the car goes on as a red car with no triage: the culprit call.
    const late = await triageWorld(dbs, "c");
    late.w.ctx.now = new Date(Date.parse(LATER) + 3 * PARAMS.ciMs);
    await handleFailures(late.w.ctx, await loadTrain(late.db, REPO), new Map([[late.red.id, failed()], [late.above.id, failed()]]), late.o);
    assert.ok(late.w.events.some((e) => e.kind === "car-fix-ended" && e.car === late.red.id), "the running triage is cancelled");
    assert.equal(late.asked.length, 1, "the culprit call decides instead");
    assert.ok((await loadTrain(late.db, REPO)).cars.some((c) => c.parentId === late.above.id), "the paused car runs again once the wait ran out, though the red car still reads red");
  } finally {
    for (const db of dbs) await db.close();
  }
});

test("cars paused for a red car's triage run again as soon as it judges a flake, and the flaky car is rerun", async () => {
  const dbs: Db[] = [];
  try {
    const t = await triageWorld(dbs, "d");
    await t.end("nothing-to-do", { verdict: "flake", culprits: [], why: "the runner ran out of disk", ran: null });
    await handleFailures(t.w.ctx, await loadTrain(t.db, REPO), new Map([[t.red.id, failed()], [t.above.id, failed()]]), t.o);
    assert.equal(t.w.reran.length, 1, "the red car's failed jobs are rerun once");
    const after = await loadTrain(t.db, REPO);
    const back = after.cars.find((c) => c.parentId === t.above.id);
    assert.ok(back && back.base === t.red.tip && after.cars.some((c) => c.id === t.red.id), "the paused car is rebuilt on the red car, which stays");
  } finally {
    for (const db of dbs) await db.close();
  }
});
