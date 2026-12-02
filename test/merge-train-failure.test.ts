// Failure handling of the merge train (src/merge/train/failure.ts): a culprit leaves the train for good, a known flake is rerun only
// once, a K-split keeps the culprit in its first failing part, and an ejection that did not remove the failure sends the PR back.
// The car CI is faked; the cars, ejections and events are real rows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadEjections, loadTrain, openBurst, recordEjections, updateCars } from "../src/data/merge/train.ts";
import type { Db } from "../src/db/index.ts";
import type { FailingTest } from "../src/item/contract.ts";
import type { BatchGit } from "../src/merge/batch-git.ts";
import type { MergeEvent } from "../src/merge/train/events.ts";
import { applyVerdict, decideFailure, handleFailures, splitParts, type RedFacts, type StartInput } from "../src/merge/train/failure.ts";
import type { Car, CarCi, CarCiReading, CarMember, Params, PassCtx, Waiting } from "../src/merge/train/types.ts";
import { testDatabase } from "./test-db.ts";

const REPO = "app";
const AT = "2026-12-01T10:00:00.000Z";
const LATER = "2026-12-01T10:20:00.000Z";
const PARAMS: Params = { repo: REPO, ciMs: 3_600_000, quietMs: 120_000, holdMs: 600_000, runs: 4, paceMs: 900_000, beta: 1, layer: 8, rate: 0.1 };

const member = (n: number): CarMember => ({ number: n, head: `head${n}`, resolved: false });
const waiting = (n: number): Waiting => ({ item: { repo: REPO, number: n }, head: `head${n}`, approver: null, queuedAt: AT, rank: {} as Waiting["rank"], redMain: null, resolution: null });
const failed = (at = AT): CarCiReading => ({ state: "failed", runs: [{ runId: 7, workflow: "ci", createdAt: AT, startedAt: AT, completedAt: at, conclusion: "failure", cancelled: false }], first: { runId: 7, job: "test", at }, at, ended: true });

type World = { ctx: PassCtx; events: MergeEvent[]; started: StartInput[]; reran: number[][]; failing: Map<string, FailingTest[]> };

/** A pass context over `db` with a faked car CI; `start` opens the rebuilt cars as real rows, one car per layer. */
function worldOf(db: Db, queue: Waiting[]): World {
  const events: MergeEvent[] = [];
  const started: StartInput[] = [];
  const reran: number[][] = [];
  const failing = new Map<string, FailingTest[]>();
  const ci = {
    failing: async (car: Car) => failing.get(car.tip) ?? [],
    rerunFailed: async (_car: Car, ids: readonly number[]) => { reran.push([...ids]); return true; },
    cancel: async () => {},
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
  return { ctx, events, started, reran, failing };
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
