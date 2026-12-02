// Synthetic local calls exercise the rig's asynchronous driver without dashboard, helper or network processes.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import { test, type TestContext } from "node:test";
import { MIX, Rig } from "../scripts/loadtest/rig.mjs";
import * as remoteCalls from "../src/remote/calls.ts";
import { SCRATCH } from "./scratch.ts";
import { testDatabase } from "./test-db.ts";

const kind = MIX.find((k) => k.id === "classify.haiku")!;
const deferred = () => Promise.withResolvers<void>();
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

async function localRig(t: TestContext) {
  // The migrated app schema dominates this integration fixture's runtime.
  const fixture = await testDatabase("", "sqlite");
  const db = await fixture.open({ app: true });
  const raw = db.sync!;
  const dir = mkdtempSync(join(SCRATCH, "rig-calls-"));
  const oldScale = process.env.AUTOCRAFT_REMOTE_TIME_SCALE;
  const rig = new Rig({ name: "driver", dir, users: 0, parallel: 1, timeFactor: 0 });
  rig.db = raw;
  rig.repos = ["rigrepo"];
  rig.ledgerPort = 0;
  rig.proxy = { stop: async () => {} } as typeof rig.proxy;
  rig.ledgerServer = { close: () => {} } as typeof rig.ledgerServer;
  t.after(async () => {
    if (raw.isOpen) await rig.stop();
    await fixture.close();
    rig.dashLog.end();
    await finished(rig.dashLog);
    rmSync(dir, { recursive: true, force: true });
    if (oldScale === undefined) delete process.env.AUTOCRAFT_REMOTE_TIME_SCALE;
    else process.env.AUTOCRAFT_REMOTE_TIME_SCALE = oldScale;
  });
  return { rig, raw, db };
}

/** Capture the real interval callback; tests decide when it fires without wall-clock sleeps. */
function interval(t: TestContext) {
  let fire: (() => void) | undefined, cleared = false;
  const handle = {} as ReturnType<typeof setInterval>;
  t.mock.method(globalThis, "setInterval", (callback: () => void) => { fire = callback; return handle; });
  t.mock.method(globalThis, "clearInterval", (value: unknown) => { if (value === handle) cleared = true; });
  return { tick: () => { assert.ok(fire); fire(); }, get cleared() { return cleared; } };
}

test("rig enqueue tracks committed numeric call ids and leaves rejected calls untracked", async (t) => {
  const { rig, raw } = await localRig(t);
  const id = await rig.enqueue(kind, { secs: 0 });
  assert.equal(typeof id, "number");
  assert.equal([...rig.calls.values()][0]!.id, id, "tracking uses the committed id, not the enqueue promise");
  assert.equal(raw.prepare("SELECT id FROM main.remote_calls WHERE id = ?").get(id)!.id, id);
  const before = [...rig.calls.values()];
  raw.exec("CREATE TRIGGER reject_rig_call BEFORE INSERT ON remote_calls BEGIN SELECT RAISE(ABORT, 'synthetic enqueue rejection'); END");
  await assert.rejects(rig.enqueue(kind, { secs: 0 }), /synthetic enqueue rejection/);
  assert.deepEqual([...rig.calls.values()], before, "a failed database write cannot become a tracked call");
});

test("rig polling serializes expiry before collection and shutdown waits for the active pass", { timeout: 10_000 }, async (t) => {
  const { rig, raw } = await localRig(t);
  const id = await rig.enqueue(kind, { secs: 0 });
  raw.prepare("UPDATE main.remote_calls SET state = 'leased', attempt = max_attempts, leased_at = 0, heartbeat_at = 0, seen_at = 0 WHERE id = ?").run(id);
  const clock = interval(t), entered = deferred(), release = deferred();
  const order: string[] = [];
  let expiryCalls = 0, stopped = false;
  const cache = (rig as Rig & { cache: { calls: typeof remoteCalls } }).cache;
  cache.calls = { ...remoteCalls, expireLeases: async (db, now = Date.now(), callId) => {
    expiryCalls++;
    assert.equal(raw.prepare("SELECT seen_at FROM main.remote_calls WHERE id = ?").get(id)!.seen_at, now, "caller liveness is refreshed before expiry");
    entered.resolve();
    await release.promise;
    await remoteCalls.expireLeases(db, now, callId);
    order.push("expired");
  } };
  const collect = rig.collectDone.bind(rig);
  t.mock.method(rig, "collectDone", async () => { await collect(); order.push("collected"); });
  let stopping: Promise<void> | undefined;
  try {
    rig.startJobEmulator();
    clock.tick();
    await entered.promise;
    clock.tick();
    await turn();
    assert.equal(expiryCalls, 1, "another timer tick cannot overlap the blocked expiry");
    assert.deepEqual(order, [], "collection waits for asynchronous expiry");
    stopping = rig.stop().then(() => { stopped = true; });
    await turn();
    assert.ok(clock.cleared, "shutdown first prevents more timer passes");
    assert.equal(stopped, false, "shutdown waits for the active database work");
    assert.equal(raw.isOpen, true);
    release.resolve();
    await stopping;
    assert.deepEqual(order, ["expired", "collected"]);
    assert.equal([...rig.calls.values()][0]!.final, "failed", "collection observes the expired terminal lease");
    assert.equal(raw.isOpen, false);
  } finally {
    release.resolve();
    await stopping;
  }
});

test("rig retries a rejected follow-up and cannot drain while that enqueue is pending", { timeout: 10_000 }, async (t) => {
  const { rig, raw } = await localRig(t);
  const parent = await rig.enqueue({ ...kind, keepSession: true }, { secs: 0 });
  raw.prepare("UPDATE main.remote_calls SET state = 'done' WHERE id = ?").run(parent);
  const clock = interval(t), logged = deferred(), entered = deferred(), release = deferred();
  const errors: string[] = [];
  t.mock.method(rig, "note", (line: string) => { errors.push(line); logged.resolve(); });
  const enqueue = rig.enqueue.bind(rig);
  let attempts = 0, drained = false;
  t.mock.method(rig, "enqueue", async (nextKind: typeof kind, opts: { parentId?: number; secs?: number; fail?: boolean } = {}) => {
    if (opts.parentId !== parent) return await enqueue(nextKind, opts);
    attempts++;
    if (attempts === 1) throw new Error("synthetic follow-up rejection");
    entered.resolve();
    await release.promise;
    const id = await enqueue(nextKind, opts);
    // The simulated helper completes this persisted child before the next caller poll.
    raw.prepare("UPDATE main.remote_calls SET state = 'done' WHERE id = ?").run(id);
    return id;
  });
  let draining: Promise<boolean> | undefined;
  try {
    rig.startJobEmulator();
    clock.tick();
    await logged.promise;
    assert.match(errors[0]!, /synthetic follow-up rejection/, "timer errors are contained and reported");
    draining = rig.waitDrained(60_000).then((result) => { drained = true; return result; });
    await entered.promise;
    clock.tick();
    await turn();
    assert.equal(drained, false, "zero open rows cannot hide a pending follow-up enqueue");
    assert.equal(attempts, 2, "the failed follow-up is retried once, shared with the timer");
    release.resolve();
    assert.equal(await draining, true);
    const children = raw.prepare("SELECT id, state FROM main.remote_calls WHERE parent_id = ?").all(parent);
    assert.equal(children.length, 1, "the retry creates exactly one follow-up");
    assert.equal(children[0]!.state, "done");
  } finally {
    release.resolve();
    await draining;
  }
});

test("rig drain sees a parent that finishes between collection and the zero-open check", { timeout: 10_000 }, async (t) => {
  const { rig, raw } = await localRig(t);
  const parent = await rig.enqueue({ ...kind, keepSession: true }, { secs: 0 });
  const count = rig.openCalls.bind(rig);
  let finishedAtCount = false;
  t.mock.method(rig, "openCalls", () => {
    if (!finishedAtCount) {
      finishedAtCount = true;
      raw.prepare("UPDATE main.remote_calls SET state = 'done' WHERE id = ?").run(parent);
    }
    return count();
  });
  const enqueue = rig.enqueue.bind(rig), entered = deferred(), release = deferred();
  t.mock.method(rig, "enqueue", async (nextKind: typeof kind, opts: { parentId?: number; secs?: number; fail?: boolean } = {}) => {
    entered.resolve();
    await release.promise;
    const id = await enqueue(nextKind, opts);
    raw.prepare("UPDATE main.remote_calls SET state = 'done' WHERE id = ?").run(id);
    return id;
  });
  const draining = rig.waitDrained(60_000);
  try {
    const first = await Promise.race([entered.promise.then(() => "follow-up"), draining.then(() => "drained")]);
    assert.equal(first, "follow-up", "the zero-open observation must collect the newly completed parent's follow-up");
    release.resolve();
    assert.equal(await draining, true);
    assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM main.remote_calls WHERE parent_id = ?").get(parent)!.n, 1);
  } finally {
    release.resolve();
    await draining;
  }
});
