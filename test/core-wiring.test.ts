// The 10-item smoke scenario (test/sim/smoke.ts) on the real core: request(), the reducer, next(), the task, effects, item
// and sweep steps of src/runner/core-steps.ts, over the simulator's fake GitHub, Task Runners and pods. Every item ends
// where SMOKE_EXPECT says, nothing is stuck, no invariant breaks and nothing is pushed or merged outside I8.
import assert from "node:assert/strict";
import { test } from "node:test";
import { testDatabase } from "./test-db.ts";
import { runScenario } from "./sim/run.ts";
import { SMOKE_EXPECT, smokeScenario } from "./sim/smoke.ts";
import { simWorld } from "./sim/world.ts";
import { itemId } from "../src/item/contract.ts";
import { coreSimDeps } from "./core-sim.ts";
import type { Db } from "../src/db/index.ts";
import type { ItemKey } from "../src/item/contract.ts";
import type { Exec } from "../src/github/git.ts";
import { saveSettings, SETTINGS } from "../src/data/control/index.ts";
import { effectsOf, ensureItemRow, statusCandidates, writeItemRow } from "../src/data/item/index.ts";
import { layerHealthy } from "../src/effects/infra.ts";
import { endRun, insertRun, insertTask, loadTask, moveTask } from "../src/data/task/index.ts";
import { enqueue, installEffectWriters } from "../src/effects/outbox.ts";
import { coreWriters } from "../src/effects/writers.ts";
import { replyRef } from "../src/discord/request-v2.ts";
import { reloadRepoOwners } from "../src/repos.ts";
import { TEST_OWNER } from "./helpers/repos.ts";
import { effectsStep, itemStep, taskStep } from "../src/runner/core-steps.ts";
import { emit } from "../src/item/events.ts";
import { loadItemRow } from "../src/data/item/index.ts";
import { overdueNotices } from "../src/item/notices.ts";

const START = "2026-12-01T08:00:00.000Z";
const HEAD = "a".repeat(40);

test("the smoke scenario runs on the real core steps", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const db = await t.open({ app: true });
    const world = simWorld(db, START);
    await coreSimDeps(world);
    const r = await runScenario(world, smokeScenario());

    const got = r.items.map((i) => `${itemId(i.item)} ${i.state}${i.wait ? ` (${i.wait.kind})` : ""}: ${i.line}`);
    const detail = `\n${got.join("\n")}\nviolations: ${JSON.stringify(r.violations)}\noutside I8: ${JSON.stringify(r.outsideI8)}`;
    assert.deepEqual(r.violations, [], detail);
    assert.deepEqual(r.outsideI8, [], detail);
    assert.deepEqual(r.stuck, [], detail);
    // Every state change came from an event: the sweep corrected nothing.
    assert.equal(r.sweepCorrections, 0, detail);
    // The scenario's 10 items in act order; the 11th is the implementation PR.
    for (const [i, want] of SMOKE_EXPECT.entries()) {
      const item = r.items[i]!;
      assert.equal(item.state, want.state, `${want.name}: ${got[i]}${detail}`);
      if (want.wait) assert.equal(item.wait?.kind, want.wait, `${want.name}: ${got[i]}${detail}`);
    }
  } finally {
    await t.close();
  }
});

/** A database with the core on and one tracked repo holding PR #1, which a person started for review. */
async function startedPr(t: Awaited<ReturnType<typeof testDatabase>>): Promise<{ db: Db; item: ItemKey }> {
  const db = await t.open({ app: true });
  const { queryDb } = await import("../src/db/query-db.ts");
  const q = queryDb(db);
  await saveSettings(db, [{ key: SETTINGS.coreV2.name, value: "1" }], "test");
  await q.run(q.k.insertInto("main.tracked_repos").values({ name: "app", added_by: "op", added_at: START, pipeline: 1 }));
  await q.run(q.k.insertInto("main.repos").values({ name: "app", owner: TEST_OWNER, default_branch: "main" }).onConflict((oc) => oc.column("name").doUpdateSet({ owner: TEST_OWNER, default_branch: "main" })));
  await reloadRepoOwners(db);
  await q.run(q.k.insertInto("main.items").values({ repo: "app", number: 1, kind: "pr", state: "OPEN", title: "Fix a thing", author: "someone", additions: 5, deletions: 0, head_oid: HEAD, head_ref: "fix", head_repo: "someone/app", base_ref: "main", created_at: START, updated_at: START }));
  const item = { repo: "app", number: 1 };
  const row = await ensureItemRow(db, item, "pr", START);
  const by = { login: "maint", at: START, via: "github" as const };
  assert.ok(await writeItemRow(db, { ...row, state: "working", goal: "review", started: by }, row.version));
  return { db, item };
}

test("an effect the reducer queued reaches GitHub through the core's writers", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const { db, item } = await startedPr(t);
    const calls: { args: string[]; input?: string }[] = [];
    const exec: Exec = async (_cmd, args, opts) => {
      calls.push({ args, ...(opts?.input !== undefined && { input: opts.input }) });
      return args.includes("comment") ? { code: 0, stdout: `https://github.com/${TEST_OWNER}/app/pull/1#issuecomment-77\n`, stderr: "" } : { code: 0, stdout: "[]", stderr: "" };
    };
    installEffectWriters(coreWriters({ exec }));
    await enqueue(db, [{ item, as: null, key: "reply:1", kind: "comment", body: "The fix is in.", note: { kind: "reply", model: null } }], START);
    await effectsStep(db, START, { querier: null });
    const post = calls.find((c) => c.args.includes("comment") && c.args.includes("1"));
    assert.ok(post, `no comment was posted: ${JSON.stringify(calls.map((c) => c.args))} ${JSON.stringify(await effectsOf(db, item))}`);
    assert.match(post.input ?? "", /The fix is in\./);
    assert.match(post.input ?? "", /autocraft-effect:reply:1/);
    assert.deepEqual((await effectsOf(db, item)).filter((e) => e.effect.key === "reply:1").map((e) => e.state), ["done"]);
  } finally {
    installEffectWriters({});
    await t.close();
  }
});

test("a run whose end was written but whose event was lost still ends its task", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const { db, item } = await startedPr(t);
    const task = await insertTask(db, { item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, START);
    assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: START }));
    const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "maint", helper: null }, callId: null, workspaceId: null, claimedAt: START });
    // The run's end is written; the job dies before the reducer gets the event.
    assert.ok(await endRun(db, run.id, { end: "outcome", outcome: "nothing-to-do", result: { summary: "nothing to change" } }, { at: START }));
    assert.equal((await loadTask(db, task.id))?.state, "running");
    await taskStep(db, START, {}, { taskId: task.id });
    assert.notEqual((await loadTask(db, task.id))?.state, "running");
  } finally {
    await t.close();
  }
});

test("a task stopped by AutoCraft's own fault waits for a deploy of new code, with no backoff and no try", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const { db, item } = await startedPr(t);
    // The first item step under this code releases the faults recorded before it.
    await itemStep(db, START, { codeVersion: "v1" });
    const task = await insertTask(db, { item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, START);
    assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: START }));
    const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "maint", helper: null }, callId: null, workspaceId: null, claimedAt: START });
    const at = "2026-12-01T08:05:00.000Z";
    const error = "AutoCraft's own fault: the seed names no commit";
    assert.ok(await endRun(db, run.id, { end: "fault", error }, { at }));
    await emit(db, { item, at, kind: "run-ended", taskId: task.id, runId: run.id });

    const held = await loadItemRow(db, item);
    assert.equal(held?.wait?.kind, "infra", JSON.stringify(held?.wait));
    assert.equal(held?.wait?.ref, "harness");
    const queued = await loadTask(db, task.id);
    assert.equal(queued?.state, "queued");
    assert.equal(queued?.tries, task.tries);
    assert.equal(queued?.infraFailures, task.infraFailures);
    assert.equal(queued?.notBefore ?? null, null);

    // The hourly re-check keeps it waiting, and so does a restart of the same code (another handle); new code releases it.
    await itemStep(db, "2026-12-01T09:10:00.000Z", { codeVersion: "v1" });
    assert.equal((await loadItemRow(db, item))?.wait?.ref, "harness");
    const next = await t.open({ app: true });
    await itemStep(next, "2026-12-01T09:20:00.000Z", { codeVersion: "v1" });
    assert.equal((await loadItemRow(next, item))?.wait?.ref, "harness");
    await itemStep(next, "2026-12-01T09:30:00.000Z", { codeVersion: "v2" });
    assert.notEqual((await loadItemRow(next, item))?.wait?.ref, "harness");
  } finally {
    await t.close();
  }
});

test("a layer's health flip is seen once across processes, and its check runs only while something needs it", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const { db, item } = await startedPr(t);
    const row = (await loadItemRow(db, item))!;
    const wait = { kind: "infra" as const, ref: "github" as const, since: START, detail: { layer: "github" as const } };
    assert.ok(await writeItemRow(db, { ...row, state: "waiting", wait }, row.version));
    let checks = 0;
    const github = (healthy: boolean) => ({ codeVersion: "v1", probe: async () => (checks++, new Map([["github" as const, healthy]])) });
    await itemStep(db, START, github(false));
    assert.equal(await layerHealthy("github", db), false);
    // Another process finds it healthy again: the flip is reported once, then nothing waits on the layer.
    const other = await t.open({ app: true });
    const back = await itemStep(other, "2026-12-01T08:06:00.000Z", github(true));
    assert.ok(back.did > 0);
    assert.equal(await layerHealthy("github", db), true);
    const fresh = (await loadItemRow(db, item))!;
    assert.ok(await writeItemRow(db, { ...fresh, state: "working", wait: null }, fresh.version));
    const before = checks;
    await itemStep(db, "2026-12-01T08:20:00.000Z", github(true));
    assert.equal(checks, before);
  } finally {
    await t.close();
  }
});

test("status comments render only for started items and comments still open, never for a final one", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const { db, item } = await startedPr(t);
    const { queryDb } = await import("../src/db/query-db.ts");
    const q = queryDb(db);
    const idle = { repo: "app", number: 2 }, closed = { repo: "app", number: 3 }, commented = { repo: "app", number: 4 };
    for (const i of [idle, closed, commented]) await ensureItemRow(db, i, "pr", START);
    const c = (await loadItemRow(db, closed))!;
    assert.ok(await writeItemRow(db, { ...c, state: "closed", started: { login: "maint", at: START, via: "github" } }, c.version));
    const status = (number: number, line: string, final: number) => ({ repo: "app", number, comment_id: String(number), line, final, updated_at: START });
    await q.run(q.k.insertInto("main.pr_status_comments").values([status(3, "Closed", 1), status(4, "Waiting", 0)]));
    const keys = (await statusCandidates(db)).map((x) => itemId(x.item));
    assert.deepEqual(keys, [itemId(item), itemId(commented)]);
    assert.deepEqual((await statusCandidates(db, { changedSince: "2027-01-01T00:00:00.000Z" })).map((x) => itemId(x.item)), []);
  } finally {
    await t.close();
  }
});

test("waits past their bound tell their holder once: the approver daily for a runner, the person once for a sign-in", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const { db, item } = await startedPr(t);
    const row = (await loadItemRow(db, item))!;
    const approved = { ...row, state: "waiting" as const, approved: { login: "ann", at: START, via: "github" as const } };
    const runner = (number: number, since: string) => ({
      ...approved, item: { repo: "app", number },
      wait: { kind: "runner" as const, ref: "login:ann" as const, since, detail: { task: "review" as const, login: "ann" } },
    });
    const access = { ...approved, item: { repo: "app", number: 4 }, wait: { kind: "access" as const, ref: "login:bob" as const, since: START, detail: { login: "bob", write: "merge" as const } } };
    const now = "2026-12-01T09:00:00.000Z";
    const fresh = runner(3, "2026-12-01T08:50:00.000Z");
    const first = overdueNotices([runner(1, START), runner(2, START), fresh, access], now);
    // Two of ann's items are past 30 minutes: one notice names both; bob's sign-in is not a day old yet.
    assert.deepEqual(first.map((e) => e.kind === "notify" && e.login), ["ann"]);
    assert.match(first[0]!.kind === "notify" ? first[0]!.text : "", /app#1, app#2/);
    const later = overdueNotices([runner(1, START), runner(2, START), fresh, access], "2026-12-01T20:00:00.000Z");
    assert.equal(later.find((e) => e.kind === "notify" && e.login === "ann")?.key, first[0]!.key, "a second notice the same day");
    const nextDay = overdueNotices([runner(1, START), access], "2026-12-02T09:00:00.000Z");
    assert.notEqual(nextDay.find((e) => e.kind === "notify" && e.login === "ann")?.key, first[0]!.key);
    const bob = nextDay.find((e) => e.kind === "notify" && e.login === "bob");
    assert.ok(bob);
    assert.equal(overdueNotices([access], "2026-12-05T09:00:00.000Z")[0]?.key, bob.key, "a sign-in wait tells once");
  } finally {
    await t.close();
  }
});

test("a Discord-sent reply effect reaches the Discord writer through installEffectWriters", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const { db, item } = await startedPr(t);
    const sent: { channel: string; body: any }[] = [];
    installEffectWriters(coreWriters({ discord: () => ({ createMessage: async (channel: string, body: any) => { sent.push({ channel, body }); return { id: "1" } as never; }, startThread: async () => ({ id: "2" }) }), discordKeys: () => null }));
    await enqueue(db, [{ item, as: null, key: "reply:d1", kind: "reply", via: "discord", ref: replyRef({ guildId: "11", channelId: "22", messageId: "33" }), body: "Answer." }], START);
    await effectsStep(db, START, { querier: null });
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.channel, "22");
    assert.deepEqual((await effectsOf(db, item)).filter((e) => e.effect.key === "reply:d1").map((e) => e.state), ["done"]);
  } finally {
    installEffectWriters({});
    await t.close();
  }
});
