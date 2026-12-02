// Synthetic rig users and repositories; no live credentials or external services.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Rig } from "../scripts/loadtest/rig.mjs";
import { loadToken } from "../src/dash/mcp/tokens.ts";
import { dbFor } from "./helpers/raw-db.ts";
import { SCRATCH } from "./scratch.ts";

test("load-test setup gives every helper an authenticatable runner credential", async (t) => {
  mkdirSync(SCRATCH, { recursive: true });
  const dir = mkdtempSync(join(SCRATCH, "loadtest-rig-setup-"));
  const rig = new Rig({ name: "setup", dir, users: 2, repos: 2, parallel: 1, timeFactor: 1 });
  rig.dbPath = join(rig.dir, "mirror.db");
  t.after(async () => {
    if (rig.db) await (await dbFor(rig.db)).close();
    await new Promise<void>((resolve) => rig.dashLog.end(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  await rig.setupDb();
  assert.ok(rig.users);
  assert.equal(rig.users.length, rig.o.users);
  const db = await dbFor(rig.db);
  for (const user of rig.users) {
    const caller = await loadToken(db, user.token);
    assert.ok(caller, "the issued credential authenticates after setup returns");
    assert.equal(caller.login, user.login);
    assert.equal(caller.tokenId, user.tokenId);
    assert.equal(caller.kind, "runner");
    const permissions = await db.prepare("SELECT repo FROM main.repo_permissions WHERE login = ? AND permission = 'write' ORDER BY repo").all(user.login);
    assert.deepEqual(permissions.map((r) => r.repo), rig.repos);
  }
});
