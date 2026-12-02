import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { apiRoutes } from "../src/dash/api/index.ts";
import { loadConfig } from "../src/dash/server/config.ts";
import { startServer } from "../src/dash/server/index.ts";
import { FakeProvider } from "../src/dash/server/provider.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";

test("the helper script is served without a token at /mcp/autocraft.mjs and /worker/autocraft.mjs", async () => {
  mkdirSync(SCRATCH, { recursive: true });
  const dir = mkdtempSync(join(SCRATCH, "helper-route-"));
  const permsFile = join(dir, "perms.json");
  writeFileSync(permsFile, "{}");
  const db = await connectDb(join(dir, "dash.db"));
  const config = loadConfig({ AUTOCRAFT_DEV_AUTH: "1", AUTOCRAFT_LISTEN: "127.0.0.1:0", AUTOCRAFT_DB: join(dir, "dash.db"), AUTOCRAFT_DEV_PERMS: permsFile });
  const s = await startServer({ config, db, provider: new FakeProvider(permsFile), routes: apiRoutes({ githubUserId: async () => null }) });
  try {
    const file = readFileSync(new URL("../worker/autocraft.mjs", import.meta.url), "utf8");
    for (const p of ["/mcp/autocraft.mjs", "/worker/autocraft.mjs"]) {
      const r = await fetch(s.url + p);
      assert.equal(r.status, 200, p);
      assert.match(r.headers.get("content-type") ?? "", /javascript/);
      assert.equal(await r.text(), file);
    }
    assert.equal((await fetch(s.url + "/mcp/autocraft.mjs", { method: "HEAD" })).status, 200);
    assert.notEqual((await fetch(s.url + "/mcp/other.mjs")).status, 200);
  } finally {
    await s.close();
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
