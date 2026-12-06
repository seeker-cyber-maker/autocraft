// A claim counts a workspace slot as free and records its run with no workspace yet; the run requests its workspace only after
// its start work. Until then the launcher keeps that slot from any workspace that is not an item session's (an agent's, the
// CLI's, a try session's), so the claimed run's workspace starts first once it is requested.
import assert from "node:assert/strict";
import { test } from "node:test";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { writeSetting } from "../src/data/control/index.ts";
import { insertRun, insertSession, insertTask, moveTask, updateSession } from "../src/data/task/index.ts";
import { createEnv } from "../src/build/envs.ts";
import type { ExecResult, KPod, KubeApi } from "../src/build/kube-api.ts";
import { workspacePass, WorkspaceState } from "../src/build/workspace-launch.ts";
import { createWorkspace, getWorkspace, ITEM_SESSION_WORKSPACE_OWNER } from "../src/build/workspaces.ts";
import { workspaceSlotFree } from "../src/item/facts.ts";

class FakeKube implements KubeApi {
  async getNode() { return null; }
  async listPods() { return []; }
  async createPod() {}
  async deletePod() {}
  async podLog() { return ""; }
  async listPvcs() { return []; }
  async createPvc() {}
  async deletePvc() {}
  async canI() { return true; }
  async resizePodCpu(_ns: string, name: string): Promise<KPod> { return { metadata: { name } }; }
  async exec(): Promise<ExecResult> {
    return { exitCode: 2, stdout: Buffer.from("WS error usage unknown\n"), stderr: Buffer.alloc(0), truncated: false };
  }
}

const item = { repo: "open-app", number: 7 };

/** One session environment with a single workspace slot, and nothing in it. */
async function setup() {
  const db = await connectDb(":memory:");
  await writeSetting(db, "core_v2", "1");
  await db.script("INSERT INTO tracked_repos (name, pipeline) VALUES ('open-app', 1)");
  await putRepos(db, { name: "open-app", visibility: "public" });
  await createEnv(db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2, settings: { image: "autocraft:test", toolchainImages: { "rust-stable": "rust-stable:test" }, workspaceSlots: 1 } }, "op");
  const state = new WorkspaceState();
  const pass = async () => {
    await workspacePass({ db, api: new FakeKube(), defaultImage: null, log: () => {} }, state);
    await state.idle();
  };
  // A workspace that is not an item session's, as an agent or the CLI requests one.
  const other = async () => await createWorkspace(db, { repo: "open-app", baseSha: "c".repeat(40), envId: "pods", owner: "cli" });
  return { db, pass, other };
}

test("with no claimed run, a workspace that is not an item session's takes a free slot", async () => {
  const s = await setup();
  const id = await s.other();
  await s.pass();
  assert.equal((await getWorkspace(s.db, id))!.state, "starting");
  await s.db.close();
});

test("a claimed run's workspace gets the slot its claim counted, ahead of a workspace requested before it", async () => {
  const s = await setup();
  const at = new Date().toISOString();
  const session = await insertSession(s.db, { item, form: "read-only", workspaceId: null, head: null, lastCallId: null, startedAt: at });
  const task = await insertTask(s.db, { item, kind: "review", scope: null, pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: "a".repeat(40) }, at);
  assert.ok(await moveTask(s.db, task.id, ["queued"], { state: "running", at }));
  await insertRun(s.db, { taskId: task.id, try: 1, runner: { login: "runner", helper: null }, callId: null, workspaceId: null, claimedAt: at });
  assert.equal(await workspaceSlotFree(s.db, { repo: "open-app", number: 8 }, Date.now()), false, "the claimed run holds the one slot");

  const other = await s.other();
  await s.pass();
  assert.equal((await getWorkspace(s.db, other))!.state, "requested", "the other workspace leaves the promised slot free");

  const own = await createWorkspace(s.db, { repo: "open-app", baseSha: "a".repeat(40), envId: "pods", owner: `${ITEM_SESSION_WORKSPACE_OWNER} ${session.id}` });
  await updateSession(s.db, session.id, { workspaceId: String(own), head: "a".repeat(40) });
  assert.ok(own > other, "the run's workspace is requested after the other one");
  await s.pass();
  assert.equal((await getWorkspace(s.db, own))!.state, "starting", "the run's workspace starts in the slot");
  assert.equal((await getWorkspace(s.db, other))!.state, "requested", "the other workspace still waits");
  await s.db.close();
});
