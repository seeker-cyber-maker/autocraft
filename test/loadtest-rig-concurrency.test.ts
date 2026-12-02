// Synthetic credentials exercise the load rig's per-runner limits without starting dashboard or helper processes.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import { test } from "node:test";
import { Rig } from "../scripts/loadtest/rig.mjs";
import { createToken } from "../src/dash/mcp/tokens.ts";
import { loadClaimFacts } from "../src/data/runners/calls-claim.ts";
import { loadHelpers, saveHelperStatus } from "../src/data/runners/helpers.ts";
import type { HelperStatus } from "../src/data/runners/types.ts";
import { SCRATCH } from "./scratch.ts";
import { testDatabase } from "./test-db.ts";

test("load rig keeps each credential's requested cap through status reports and reconfiguration", async (t) => {
  // Migrating the app schema accounts for most of this integration test's runtime.
  const fixture = await testDatabase("", "sqlite");
  const db = await fixture.open({ app: true });
  const parallel = 2, failingParallel = 5, login = "rig-limit-user", now = Date.now();
  const oldScale = process.env.AUTOCRAFT_REMOTE_TIME_SCALE;
  const dir = mkdtempSync(join(SCRATCH, "rig-concurrency-"));
  const rig = new Rig({ name: "runner-limits", dir, users: 2, parallel, timeFactor: 1 });
  t.after(async () => {
    rig.dashLog.end();
    await finished(rig.dashLog);
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
    if (oldScale === undefined) delete process.env.AUTOCRAFT_REMOTE_TIME_SCALE;
    else process.env.AUTOCRAFT_REMOTE_TIME_SCALE = oldScale;
  });
  t.mock.method(rig, "spawnHelper", () => {});
  rig.db = db.sync!;
  rig.proxyPort = 0;
  await db.run(db.k.insertInto("main.access").values({ login, role: "maintainer" }));
  // Keep initialization independent of setupDb's separate async-token repair. These credentials have no helper row yet.
  rig.users = [];
  for (const label of ["normal", "failing"]) {
    const { token, row } = await createToken(db, login, label, { kind: "runner" });
    rig.users.push({ login, token, tokenId: row.id });
  }
  const users = rig.users;
  const caps = async () => await Promise.all(users.map(async (u) =>
    (await loadClaimFacts(db, { tokenId: u.tokenId, login, role: "maintainer" }, { now })).maxCalls));

  rig.startHelper(0);
  rig.startHelper(1, { parallel: failingParallel, failing: true });
  assert.deepEqual(await caps(), [parallel, failingParallel], "one login's credentials keep their own scenario limits");

  const first = users[0]!.tokenId;
  const status: HelperStatus = { readiness: "ready", harness: "claude", models: { top: "test-model" }, reserve: { fiveHour: 20, weekly: 20 },
    slots: parallel, busy: 1, machine: { hostname: "rig-machine", platform: "linux", arch: "x64" } };
  await saveHelperStatus(db, first, login, status, now);
  const before = (await loadHelpers(db, [login], now)).get(login)!.find((h) => h.tokenId === first)!;
  const changedParallel = parallel + 1;
  rig.startHelper(0, { parallel: changedParallel });
  const after = (await loadHelpers(db, [login], now)).get(login)!.find((h) => h.tokenId === first)!;
  assert.deepEqual(after, { ...before, maxCalls: changedParallel }, "reconfiguration preserves the existing runner status");

  await saveHelperStatus(db, first, login, { ...status, busy: 0 }, now + 1);
  assert.deepEqual(await caps(), [changedParallel, failingParallel], "later reports keep both credential limits");
});
