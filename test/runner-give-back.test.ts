// A Task Runner that keeps giving its bound calls back cools off; a busy one keeps its calls and is not counted.
import assert from "node:assert/strict";
import { queryDb } from "../src/db/query-db.ts";
import { dropSnapshotCache } from "../src/data/runners/snapshot-cache.ts";
import { DROP_DEDUPE_MS, DROP_LIMIT } from "../src/remote/cooloff.ts";
import { GIVE_BACK_AFTER_MS, giveBackCheck } from "../src/runner/core-route.ts";
import { both, NOW, seedCall, seedRunners } from "./data/runners-helpers.ts";

both("giveBackCheck: repeated not-ready give-backs cool the runner's credential off; a busy runner's waiting call is not given back", async ({ db }) => {
  const q = queryDb(db);
  const [notReady, busy] = await seedRunners(db, 2);
  await q.run(q.k.updateTable("main.remote_helpers").set({ readiness: "failing" }).where("token_id", "=", notReady!));
  // u1's one slot runs a call, so it is full.
  await q.run(q.k.updateTable("main.remote_helpers").set({ slots: 1 }).where("token_id", "=", busy!));
  await seedCall(db, { state: "leased", tokenId: busy!, userLogin: "u1", tier: "top" });
  const cooloff = async (token: number) => q.get(q.k.selectFrom("main.remote_runner_cooloffs").select(["until", "reason"]).where("token_id", "=", token));

  for (let i = 0; i < DROP_LIMIT; i++) {
    const at = NOW + i * (DROP_DEDUPE_MS + 60_000), back = at + GIVE_BACK_AFTER_MS;
    await q.run(q.k.updateTable("main.remote_helpers").set({ reported_at: back }).where("token_id", "in", [notReady!, busy!]));
    await q.run(q.k.updateTable("main.remote_calls").set({ heartbeat_at: back }).where("state", "=", "leased"));
    dropSnapshotCache(db);
    const gone = giveBackCheck(db, "u0", "org/b", "top"), full = giveBackCheck(db, "u1", "org/b", "top");
    assert.equal(await gone(at), null);
    assert.match((await gone(back)) ?? "", /not-ready/);
    await gone.gaveBack(1000 + i, back);
    assert.equal(await full(at), null);
    assert.equal(await full(back), null, "a busy runner keeps its call");
    assert.equal(full.unable(), false);
  }
  const c = await cooloff(notReady!);
  assert.ok(c && Number(c.until) > NOW, "the runner that kept giving calls back is cooling off");
  assert.match(c.reason ?? "", /gave its calls back .*not ready/);
  assert.equal(await cooloff(busy!), undefined, "the busy runner is not");
});
