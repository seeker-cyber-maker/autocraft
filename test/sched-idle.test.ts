import { test } from "node:test";
import assert from "node:assert/strict";
import { workspaceEntry } from "../src/sched/idle.ts";
import type { IdleWorkspace } from "../src/data/sched/index.ts";

const NOW = Date.parse("2026-12-02T12:00:00Z");
const ago = (ms: number): string => new Date(NOW - ms).toISOString();
const ws = (id: number, state: string, waitedMs: number, unprepared = false): IdleWorkspace =>
  ({ id, envId: "pods", state, stateAt: ago(waitedMs), lastCallAt: null, unprepared, callState: null });

test("a request waiting past a minute on a pool with free slots is idle-while-waiting with its rule; one also waiting on its gate read is not", () => {
  const rows = [ws(1, "ready", 0), ws(2, "requested", 3 * 60_000), ws(3, "requested", 5 * 60_000, true), ws(4, "requested", 10_000)];
  const { idle: e, kept } = workspaceEntry({ nowMs: NOW, envs: [{ id: "pods", enabled: true, slots: 3, health: null }], rows, session: null, claims: [] });
  assert.ok(e.free > 0);
  assert.equal(e.waiting, 1);
  assert.equal(e.oldestMs, 3 * 60_000);
  assert.deepEqual(e.rules.map((r) => r.rule), ["requested and not started by the launcher"]);
  assert.equal(kept.waiting, 0);

  const full = workspaceEntry({ nowMs: NOW, envs: [{ id: "pods", enabled: true, slots: 1, health: null }], rows, session: null, claims: [] }).idle;
  assert.equal(full.waiting, 0, "a full pool has nothing idle");
});
