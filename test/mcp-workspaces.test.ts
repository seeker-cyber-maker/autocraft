// Workspaces through the MCP server: offered only where a kubernetes environment takes workspaces, opened on a recorded
// default-branch commit, seen only by their owner (an operator's override is audited), the patch applied before any other
// call, results (images too) returned through the runner's agent server, a call that outlives its wait read later, builds
// that run their lines one after another with a live state, and a revoked permission that closes the login's workspaces.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { addLogin, setWorkspaces } from "../src/access.ts";
import { AgentWorkspaceServer, SETUP_TOOL } from "../src/build/agent-workspaces.ts";
import { createEnv } from "../src/build/envs.ts";
import type { KubeApi } from "../src/build/kube-api.ts";
import { MAX_PATCH_BYTES } from "../src/build/tasks.ts";
import { getWorkspace, moveWorkspace } from "../src/build/workspaces.ts";
import type { WorkspaceToolResult } from "../src/build/workspace-tools.ts";
import { handleMcp, type McpEnv } from "../src/dash/mcp/index.ts";
import type { Role } from "../src/dash/types.ts";
import { OPERATOR, world, type World } from "./world-db.ts";

const MAIN = "a".repeat(40);
let current: World | null = null;
afterEach(() => current?.close());

async function fresh(k8s = true): Promise<World> {
  const w = current = await (await world()).repo();
  const at = "2026-01-02T00:00:00Z";
  await w.db.run(w.db.k.insertInto("main_ci").values({ repo: "app", head_sha: MAIN, branch: "main", state: "green", failing: "[]", checks: "[]", committed_at: at, first_seen_at: at, state_changed_at: at, updated_at: at }));
  if (k8s) await createEnv(w.db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2 }, OPERATOR);
  return w;
}

const envOf = (w: World, role: Role, login = role === "operator" ? OPERATOR : "maint", canWrite = true, canAnswer = true, mayUseWorkspaces = true): McpEnv => ({
  db: w.db, baseUrl: null, credential: "connector", canAnswer, mayUseWorkspaces, expensive: () => 0,
  user: async () => ({ login, role, canWrite: async () => canWrite, canRead: async () => true }),
});

let id = 0;
const rpc = async (env: McpEnv, method: string, params?: Record<string, unknown>): Promise<any> => (await handleMcp(env, { jsonrpc: "2.0", id: ++id, method, ...(params ? { params } : {}) }))!.result;
async function call(env: McpEnv, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean; content: any[] }> {
  const r = await rpc(env, "tools/call", { name, arguments: args });
  return { text: r.content[0].text as string, isError: r.isError === true, content: r.content };
}
const json = async (env: McpEnv, name: string, args: Record<string, unknown>): Promise<any> => {
  const r = await call(env, name, { ...args, format: "json" });
  assert.equal(r.isError, false, r.text);
  return JSON.parse(r.text);
};
const names = async (env: McpEnv): Promise<string[]> => (await rpc(env, "tools/list")).tools.map((t: { name: string }) => t.name);

/** A server whose sessions answer from `answer`, recording the calls in order. */
function fakeServer(w: World, answer: (tool: string, args: any) => WorkspaceToolResult = () => ({ text: "exited 0 after 0.1 s\nok" })) {
  const ran: { tool: string; args: any }[] = [];
  const server = new AgentWorkspaceServer(w.db, null, () => {}, () => ({
    whenReady: async () => {},
    call: async (tool: string, args: unknown, row: number) => {
      ran.push({ tool, args });
      const res = answer(tool, args);
      await w.db.run(w.db.k.updateTable("workspace_calls").set({ state: "done", result: JSON.stringify(res), finished_at: new Date().toISOString() }).where("id", "=", row));
      return res;
    },
  }));
  return { server, ran };
}
/** Polls a condition every few ms; the deadline is generous because it only ends a hang, and a slow run never trips it. */
const until = async (what: string, cond: () => boolean | Promise<boolean>): Promise<void> => {
  const end = Date.now() + 30_000;
  while (!(await cond())) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};
const settle = (server: AgentWorkspaceServer): Promise<void> => until("the server to go idle", () => !server.running);
/** The agent's tool call waiting on a workspace has stored its row (a CLI row has no agent login), so a serve pass now sees it. */
const queuedFor = (w: World, ws: number): Promise<void> => until(`a queued call for workspace ${ws}`, async () =>
  (await w.db.get(w.db.k.selectFrom("workspace_calls").select("id").where("workspace_id", "=", ws).where("state", "=", "queued").where("agent_login", "is not", null))) !== undefined);

test("the workspace tools are offered to operators and maintainers only where a kubernetes environment takes workspaces", async () => {
  const none = await fresh(false);
  assert.equal((await names(envOf(none, "operator"))).includes("workspace_open"), false);
  const r = await call(envOf(none, "operator"), "workspace_open", { repo: "app" });
  assert.equal(r.isError, true);
  assert.match(r.text, /no kubernetes build environment takes workspaces/);
  none.close();
  const w = await fresh();
  for (const role of ["operator", "maintainer"] as const) {
    const list = await names(envOf(w, role));
    for (const n of ["workspace_base", "workspace_open", "workspace_build", "workspace_shell", "workspace_screenshot", "workspace_diff", "workspace_close"]) assert.ok(list.includes(n), `${role}: ${n}`);
  }
  assert.equal((await names(envOf(w, "viewer"))).includes("workspace_open"), false);
  // A credential made without commands, and a login without the workspaces permission (an operator's too), are offered none of
  // them, and a call refuses, the workspace tools included.
  for (const [env, why] of [[envOf(w, "operator", OPERATOR, true, false), /cannot send commands/], [envOf(w, "operator", OPERATOR, true, true, false), /does not have the workspaces permission/]] as const) {
    assert.deepEqual((await names(env)).filter((n) => n.includes("workspace")), []);
    for (const [name, args] of [["workspace_open", { repo: "app" }], ["list_workspaces", {}], ["workspace_build", { workspace: 1, steps: ["true"] }], ["workspace_shell", { workspace: 1, command: "ls" }], ["workspace_read", { workspace: 1, path: "x" }]] as const) {
      const r = await call(env, name, args);
      assert.equal(r.isError, true, name);
      assert.match(r.text, why, name);
    }
  }
});

test("a workspace opens on the current head by default, never on an unrecorded commit, at most three per user, and its patch is queued as its setup", async () => {
  const w = await fresh();
  const maint = envOf(w, "maintainer");
  assert.equal((await call(maint, "workspace_open", { repo: "app", base: "c".repeat(40) })).isError, true);
  assert.match((await call(maint, "workspace_open", { repo: "app", patch: "diff --git a/x b/x\nGIT binary patch\n" })).text, /binary/);
  const v = await json(maint, "workspace_open", { repo: "app", patch: "diff --git a/x b/x\n" });
  assert.equal(v.base, MAIN);
  assert.equal(v.owner, "maint");
  assert.equal(v.patch, "queued");
  assert.equal((await getWorkspace(w.db, v.id))!.owner, "agent:maint");
  await call(maint, "workspace_open", { repo: "app" });
  await call(maint, "workspace_open", { repo: "app" });
  const fourth = await call(maint, "workspace_open", { repo: "app" });
  assert.equal(fourth.isError, true);
  assert.match(fourth.text, /already has 3 live workspaces/);
  assert.equal((await call(envOf(w, "maintainer", "maint", false), "workspace_open", { repo: "app" })).isError, true, "a maintainer needs write access");
});

test("a workspace is seen only by who opened it; an operator's use of another's is audited, and the tools reach no other workspace", async () => {
  const w = await fresh();
  const ws = (await json(envOf(w, "maintainer"), "workspace_open", { repo: "app" })).id;
  const other = envOf(w, "maintainer", "someone-else");
  for (const [name, args] of [["workspace_status", { workspace: ws }], ["workspace_shell", { workspace: ws, command: "ls", wait_sec: 0 }], ["workspace_build", { workspace: ws, steps: ["true"], wait_sec: 0 }], ["workspace_close", { workspace: ws }]] as const) {
    const r = await call(other, name, args);
    assert.equal(r.isError, true, name);
    assert.match(r.text, /no workspace \d+ of yours/, name);
  }
  assert.deepEqual((await json(other, "list_workspaces", {})).workspaces, []);
  assert.equal((await call(other, "list_workspaces", { all_users: true })).isError, true, "only operators list everyone's");
  const op = envOf(w, "operator");
  const overrides = async () => (await w.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'mcp-workspace-override'").get() as { n: number }).n;
  assert.deepEqual((await json(op, "list_workspaces", {})).workspaces, [], "an operator's own list holds only theirs");
  assert.equal(await overrides(), 0);
  assert.deepEqual((await json(op, "list_workspaces", { all_users: true })).workspaces.map((x: { id: number }) => x.id), [ws]);
  assert.equal((await call(op, "workspace_status", { workspace: ws })).isError, false);
  assert.equal(await overrides(), 2);
  const { createWorkspace } = await import("../src/build/workspaces.ts");
  const cli = await createWorkspace(w.db, { repo: "app", baseSha: MAIN, envId: "pods", owner: "cli" });
  assert.equal((await call(envOf(w, "operator"), "workspace_shell", { workspace: cli, command: "ls", wait_sec: 0 })).isError, true);
  assert.equal((await w.db.prepare("SELECT COUNT(*) AS n FROM workspace_calls WHERE workspace_id = ?").get(cli) as { n: number }).n, 0);
});

test("the patch is applied before any other call, results and images come back, and a call past its wait is read later", async () => {
  const w = await fresh();
  const maint = envOf(w, "maintainer");
  const ws = (await json(maint, "workspace_open", { repo: "app", patch: "diff --git a/x b/x\n" })).id;
  const png = "iVBORw0KGgo=";
  const { server, ran } = fakeServer(w, (tool) => (tool === "screenshot" ? { text: "screenshot 1", images: [{ data: png, mimeType: "image/png" }] } : { text: "exited 0 after 0.1 s\nok" }));
  // Queued while the setup waits: the shell call does not run first.
  const pending = call(maint, "workspace_shell", { workspace: ws, command: "cargo build", wait_sec: 0 });
  const early = await pending;
  assert.match(early.text, /still running/);
  const callId = Number(/call (\d+)/.exec(early.text)![1]);
  await server.serve();
  await settle(server);
  assert.deepEqual(ran.map((r) => r.tool), ["shell"], "only the setup ran");
  assert.equal(ran[0]!.args.command, "git apply --whitespace=nowarn -");
  await server.serve();
  await settle(server);
  assert.deepEqual(ran.map((r) => r.args.command), ["git apply --whitespace=nowarn -", "cargo build"]);
  assert.match((await call(maint, "workspace_result", { workspace: ws, call: callId, wait_sec: 0 })).text, /exited 0/);
  assert.equal((await json(maint, "workspace_status", { workspace: ws })).patch, "applied");
  const shot = call(maint, "workspace_screenshot", { workspace: ws, wait_sec: 5 });
  await queuedFor(w, ws);
  await server.serve();
  const r = await shot;
  assert.equal(r.content.find((c: { type: string }) => c.type === "image")?.data, png);
});

test("a patch that did not apply refuses the workspace's other calls, and a session that cannot reach the cluster still answers", async () => {
  const w = await fresh();
  const maint = envOf(w, "maintainer");
  const ws = (await json(maint, "workspace_open", { repo: "app", patch: "diff --git a/x b/x\n" })).id;
  const { server, ran } = fakeServer(w, () => ({ text: "exited 1 after 0.1 s\nerror: patch failed: x:1" }));
  await server.serve();
  await settle(server);
  assert.match((await json(maint, "workspace_status", { workspace: ws })).patch, /^failed: exited 1/);
  const shell = call(maint, "workspace_shell", { workspace: ws, command: "cargo test", wait_sec: 5 });
  await queuedFor(w, ws);
  await server.serve();
  const r = await shell;
  assert.equal(r.isError, true);
  assert.match(r.text, /patch did not apply/);
  assert.deepEqual(ran.map((x) => x.args.command), ["git apply --whitespace=nowarn -"], "the build never ran on the unpatched tree");

  // Outside the cluster the session only refuses, without settling its row: the server stores that answer.
  const plain = (await json(maint, "workspace_open", { repo: "app" })).id;
  const offline = new AgentWorkspaceServer(w.db, null, () => {});
  const read = call(maint, "workspace_read", { workspace: plain, path: "Cargo.toml", wait_sec: 5 });
  await queuedFor(w, plain);
  await offline.serve();
  const out = await read;
  assert.equal(out.isError, true);
  assert.match(out.text, /not in the cluster/);
});

test("rows the server does not own are left alone, a closed workspace refuses its queued calls, and a restart fails calls of unknown outcome", async () => {
  const w = await fresh();
  const maint = envOf(w, "maintainer");
  const ws = (await json(maint, "workspace_open", { repo: "app" })).id;
  const at = new Date().toISOString();
  // A row the CLI's `workspace tool` made runs in the CLI, never here.
  await w.db.run(w.db.k.insertInto("workspace_calls").values({ workspace_id: ws, tool: "shell", args: "{}", state: "queued", created_at: at }));
  // A row an earlier runner left running before the helper gave it a number.
  const stuck = Number((await w.db.get(w.db.k.insertInto("workspace_calls").values({ workspace_id: ws, tool: "read", args: "{}", state: "running", created_at: at, agent_login: "maint" }).returning("id")))!.id);
  const { server, ran } = fakeServer(w);
  await server.recover();
  assert.equal((await w.db.get(w.db.k.selectFrom("workspace_calls").select("state").where("id", "=", stuck)))!.state, "failed");
  await server.serve();
  assert.deepEqual(ran, []);
  const queued = call(maint, "workspace_read", { workspace: ws, path: "Cargo.toml", wait_sec: 5 });
  await queuedFor(w, ws);
  assert.match((await call(maint, "workspace_close", { workspace: ws })).text, /closed/);
  const r = await queued;
  assert.equal(r.isError, true);
  assert.match(r.text, /closed/);
  assert.equal((await getWorkspace(w.db, ws))!.state, "ended");
  assert.equal((await call(maint, "workspace_shell", { workspace: ws, command: "ls" })).isError, true);
  assert.equal((await w.db.prepare("SELECT COUNT(*) AS n FROM workspace_calls WHERE tool = ?").get(SETUP_TOOL) as { n: number }).n, 0);
});

test("agents' workspaces take at most half of an environment's workspace slots over all users, also for calls made at once", async () => {
  const w = await fresh(false);
  await createEnv(w.db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2, settings: { workspaceSlots: 4 } }, OPERATOR);
  const open = (login: string) => call(envOf(w, "maintainer", login), "workspace_open", { repo: "app" });
  const all = await Promise.all(["ann", "bea", "cal", "dee"].map(open));
  assert.equal(all.filter((r) => !r.isError).length, 2);
  assert.match(all.find((r) => r.isError)!.text, /at their limit/);
  const first = (await json(envOf(w, "operator"), "list_workspaces", { all_users: true })).workspaces[0].id;
  await call(envOf(w, "operator"), "workspace_close", { workspace: first });
  assert.equal((await open("eve")).isError, false, "a closed workspace gives its place back");
});

test("a patch that is over 1 MiB once its final newline is added is refused at once", async () => {
  const w = await fresh();
  const maint = envOf(w, "maintainer");
  const head = "diff --git a/x b/x\n";
  const full = head + " ".repeat(MAX_PATCH_BYTES - head.length);
  const r = await call(maint, "workspace_open", { repo: "app", patch: full });
  assert.equal(r.isError, true);
  assert.match(r.text, /larger than 1 MiB/);
  assert.equal((await call(maint, "workspace_open", { repo: "app", patch: full.slice(0, -1) })).isError, false);
});

test("workspace_status says when a resume rebuilt the workspace and lost changes", async () => {
  const w = await fresh();
  const maint = envOf(w, "maintainer");
  const ws = (await json(maint, "workspace_open", { repo: "app" })).id;
  assert.equal((await json(maint, "workspace_status", { workspace: ws })).restored, null);
  const checkpoint = "checkpoint 2026-01-02T23:00:00.000Z";
  const at = "2026-01-03T00:00:00.000Z";
  await moveWorkspace(w.db, ws, ["requested"], "ready", { restored: checkpoint, restored_at: at });
  const v = await json(maint, "workspace_status", { workspace: ws });
  assert.equal(v.restored, checkpoint);
  assert.equal(v.restoredAt, at);
  assert.match((await call(maint, "workspace_status", { workspace: ws })).text, /resumed .*checkpoint of 2026-01-02T23:00.*were lost/);
});

test("workspace_diff resumes a parked workspace and then reads its changes", async () => {
  const w = await fresh();
  const maint = envOf(w, "maintainer");
  const ws = (await json(maint, "workspace_open", { repo: "app" })).id;
  await moveWorkspace(w.db, ws, ["requested"], "parked", { base_commit: MAIN });
  const diff = "diff --git a/x b/x\n";
  const api = {
    listPods: async () => [{ metadata: { name: "pod", labels: { "craft.build/workspace": String(ws) } }, status: { phase: "Running" } }],
    exec: async (_ns: string, _pod: string, _container: string, argv: string[]) => ({ exitCode: 0, stdout: Buffer.from(argv[0] === "head" ? diff : "WS exited 0 1 0\n"), stderr: Buffer.alloc(0), truncated: false }),
  } as unknown as KubeApi;
  const server = new AgentWorkspaceServer(w.db, api, () => {});
  const asked = call(maint, "workspace_diff", { workspace: ws, format: "json" });
  await queuedFor(w, ws);
  await server.serve();
  // The launcher's part: once the row asks for a pod again, bring it up.
  await until("the workspace to leave parked", async () => (await getWorkspace(w.db, ws))!.state !== "parked");
  await moveWorkspace(w.db, ws, ["requested"], "ready", { pod: "pod" });
  const r = await asked;
  assert.equal(r.isError, false, r.text);
  assert.equal(JSON.parse(r.text).diff, diff);
});

test("the runner drops the session of a workspace that is no longer live", async () => {
  const w = await fresh();
  const maint = envOf(w, "maintainer");
  const ws = (await json(maint, "workspace_open", { repo: "app" })).id;
  const server = new AgentWorkspaceServer(w.db, null, () => {});
  const first = server.sessionOf(ws);
  await server.serve();
  assert.equal(server.sessionOf(ws), first, "a live workspace keeps its session");
  await call(maint, "workspace_close", { workspace: ws });
  await server.serve();
  assert.notEqual(server.sessionOf(ws), first);
});

test("a build runs its lines one after another, every line also after one fails, shows each line's state while it runs, and returns exit codes, log ends and images", async () => {
  const w = await fresh();
  const maint = envOf(w, "maintainer");
  const ws = (await json(maint, "workspace_open", { repo: "app" })).id;
  const png = "iVBORw0KGgo=";
  const exits: Record<string, number> = { "cargo build": 0, "cargo test": 101, "cargo run --bin shot": 0 };
  const lines = new Map<number, string>();
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  const ran: string[] = [];
  const server = new AgentWorkspaceServer(w.db, null, () => {}, () => ({
    whenReady: async () => {},
    call: async (tool: string, args: any, row: number) => {
      let res: WorkspaceToolResult;
      if (tool === "shell" && args.background) {
        const line = Object.keys(exits).find((c) => args.command.includes(`'${c}'`))!;
        lines.set(row, line);
        ran.push(line);
        res = { text: JSON.stringify({ id: row }) };
      } else if (tool === "shell_status") {
        const line = lines.get(args.id)!;
        if (line === "cargo test") await held;
        res = { text: `exited ${exits[line]} after 2.0 s, 10 bytes of output in all\n(no new output)` };
      } else if (tool === "shell" && args.command.startsWith("tail")) res = { text: `exited 0 after 0.1 s\nend of ${args.command.includes("line-2") ? "the tests" : "a line"}` };
      else if (tool === "shell") res = { text: "exited 0 after 0.1 s\n2048 shots/main.png\n12 out/report.txt" };
      else if (tool === "read") res = { text: "shots/main.png: image/png", images: [{ data: png, mimeType: "image/png" }] };
      else throw new Error(`unexpected ${tool}`);
      await w.db.run(w.db.k.updateTable("workspace_calls").set({ state: "done", result: JSON.stringify(res), finished_at: new Date().toISOString() }).where("id", "=", row));
      return res;
    },
  }));
  const queued = await call(maint, "workspace_build", { workspace: ws, steps: ["cargo build", "cargo test", "cargo run --bin shot"], files: ["shots/*.png", "out/*"], wait_sec: 0 });
  const build = Number(/call (\d+)/.exec(queued.text)![1]);
  await server.serve();
  await until("the second build line to run", () => ran.length >= 2);
  // While line 2 runs, the state comes from the runner's progress, not a log.
  const live = (await call(maint, "workspace_result", { workspace: ws, call: build, wait_sec: 0 })).text;
  assert.match(live, /running line 2 of 3/);
  assert.match(live, /1\. ok, \d+ s: cargo build/);
  assert.match(live, /3\. waiting: cargo run --bin shot/);
  assert.match((await call(maint, "workspace_status", { workspace: ws })).text, /build running: running line 2 of 3/);
  release();
  await settle(server);
  const done = await call(maint, "workspace_result", { workspace: ws, call: build, wait_sec: 5 });
  assert.equal(done.isError, false, done.text);
  assert.deepEqual(ran, ["cargo build", "cargo test", "cargo run --bin shot"]);
  assert.match(done.text, /2 of 3 lines passed/);
  assert.match(done.text, /2\. failed \(exit 101\)/);
  assert.match(done.text, /line 2, end of its log[^\n]*\nend of the tests/);
  assert.match(done.text, /out\/report\.txt \(12 bytes\)/);
  assert.equal(done.content.find((c: { type: string }) => c.type === "image")?.data, png);
  // The rows a build runs for its lines stay out of the workspace's recent calls.
  assert.deepEqual((await json(maint, "workspace_status", { workspace: ws })).recentCalls.map((c: { tool: string }) => c.tool), ["build"]);
});

test("taking the workspaces permission back closes the login's workspaces and refuses their queued calls", async () => {
  const w = await fresh();
  await addLogin(w.db, OPERATOR, "maint", "maintainer", null);
  assert.equal((await w.db.prepare("SELECT workspaces FROM access WHERE login = 'maint'").get() as { workspaces: number }).workspaces, 0, "off by default");
  await setWorkspaces(w.db, OPERATOR, "maint", true);
  const maint = envOf(w, "maintainer");
  const ws = (await json(maint, "workspace_open", { repo: "app" })).id;
  const mine = (await json(envOf(w, "operator"), "workspace_open", { repo: "app" })).id;
  const queued = call(maint, "workspace_build", { workspace: ws, steps: ["cargo build"], wait_sec: 5 });
  await queuedFor(w, ws);
  await setWorkspaces(w.db, OPERATOR, "Maint", false); // another spelling of the login still closes its workspaces
  const r = await queued;
  assert.equal(r.isError, true);
  assert.match(r.text, /closed/);
  assert.equal((await getWorkspace(w.db, ws))!.state, "ended");
  assert.notEqual((await getWorkspace(w.db, mine))!.state, "ended", "another login's workspace stays");
});
