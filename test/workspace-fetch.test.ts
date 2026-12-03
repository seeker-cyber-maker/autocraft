// fetch_dependencies against a fake Kubernetes API: a workspace whose environment has no crate mirror is refused before
// any pod is made; with one, the fetch pod runs on the workspace's volume with network `mirror` and the mirror's
// hostAliases, and the tool returns the Cargo.lock diff against the base commit (git run on a local checkout standing in
// for /work/src) and deletes the pod. A Node workspace's seed fetches its packages in a pod of the fetch class, with or without a
// crate mirror, and only then installs them offline in the workspace pod. The seed's fetch runs beside the model call: a shell
// call waits for it and returns its failure, a read does not wait.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { createEnv } from "../src/build/envs.ts";
import type { ExecOptions, ExecResult, KPod, KubeApi } from "../src/build/kube-api.ts";
import { WorkspaceSession } from "../src/build/workspace-tools.ts";
import { createWorkspace, getWorkspace, moveWorkspace } from "../src/build/workspaces.ts";
import { seedFetchWait, startSeedFetch } from "../src/build/workspace-fetch.ts";
import { fetchIfNeeded } from "../src/task/workspace.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { SCRATCH } from "./scratch.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "workspace-fetch-"));
const src = join(dir, "src");
mkdirSync(src);
const git = (...args: string[]) => spawnSync("git", ["-C", src, ...args], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" } });
git("init", "-q");
writeFileSync(join(src, "Cargo.lock"), "version = 4\n");
writeFileSync(join(src, "Cargo.toml"), "[package]\nname = \"app\"\n");
git("add", ".");
git("commit", "-q", "-m", "base");
const base = git("rev-parse", "HEAD").stdout.trim();

const db = await connectDb(join(dir, "ws.db"));
after(async () => await db.close());

type Spec = { metadata: { name: string; labels: Record<string, string> }; spec: { hostAliases?: { ip: string }[]; volumes: { persistentVolumeClaim?: { claimName: string } }[]; containers: { command: string[] }[] } };

class FakeKube implements Partial<KubeApi> {
  created: Spec[] = [];
  /** How the fetch pods end. */
  fetchStatus: KPod["status"] = { phase: "Succeeded", containerStatuses: [{ name: "fetch", state: { terminated: { exitCode: 0 } } }] };
  readonly live = new Map<string, Spec>();
  async listPods(_ns: string, selector: string): Promise<KPod[]> {
    if (selector.includes("craft.build/workspace=")) {
      const id = selector.split("craft.build/workspace=")[1]!;
      return [{ metadata: { name: `ws-${id}`, labels: { "craft.build/workspace": id } }, status: { phase: "Running" } } as KPod];
    }
    return [...this.live.values()].map((p) => ({
      metadata: { name: p.metadata.name, labels: p.metadata.labels },
      status: this.fetchStatus,
    }) as KPod);
  }
  async createPod(_ns: string, pod: object): Promise<void> {
    const p = pod as Spec;
    this.created.push(p);
    this.events.push(`pod ${p.metadata.labels["craft.build/network"]}`);
    this.live.set(p.metadata.name, p);
    // What cargo fetch does to the checkout on the volume.
    appendFileSync(join(src, "Cargo.lock"), "\n[[package]]\nname = \"itoa\"\nversion = \"1.0.11\"\n");
  }
  async deletePod(_ns: string, name: string): Promise<void> {
    this.live.delete(name);
  }
  async podLog(): Promise<string> {
    return "    Locking 1 package to latest compatible version\n";
  }
  readonly events: string[] = [];
  async exec(_ns: string, _pod: string, _c: string, argv: string[], _o: ExecOptions): Promise<ExecResult> {
    this.events.push(`exec ${argv.join(" ")}`);
    if (argv[0] === "sh") return { exitCode: 0, stdout: Buffer.from("Packages: +12\n"), stderr: Buffer.alloc(0), truncated: false };
    assert.equal(argv[0], "git");
    const r = spawnSync("git", argv.slice(1).map((a) => (a === "/work/src" ? src : a)), { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
    return { exitCode: r.status, stdout: r.stdout, stderr: r.stderr, truncated: false };
  }
}
const kube = new FakeKube();
const api = kube as unknown as KubeApi;

const settings = { image: "autocraft:test", toolchainImages: { "rust-stable": "toolchain:test", "node-24": "node:test" } };
await createEnv(db, { id: "plain", label: "Plain", kind: "kubernetes", slots: 2, settings }, "op");
await createEnv(db, { id: "mirrored", label: "Mirrored", kind: "kubernetes", slots: 2, settings: { ...settings, crateMirror: "10.43.0.9" } }, "op");
await db.script("INSERT INTO tracked_repos (name, pipeline) VALUES ('open-app', 1)");
await putRepos(db, { name: "open-app" });

const workspace = async (envId: string): Promise<number> => {
  const id = await createWorkspace(db, { repo: "open-app", baseSha: base, envId, owner: "test" });
  await moveWorkspace(db, id, ["requested"], "ready", { pod: `ws-${id}`, pvc: `ws-${id}`, base_commit: base });
  return id;
};
const call = async (ws: number, args: unknown) => (await callRow(ws, args)).r;
/** A fetch_dependencies call: its result and what its row stores. */
const callRow = async (ws: number, args: unknown) => {
  const row = Number((await db.get(db.k.insertInto("workspace_calls")
    .values({ workspace_id: ws, tool: "fetch_dependencies", args: JSON.stringify(args), state: "queued", created_at: new Date().toISOString() }).returning("id")))!.id);
  const r = await new WorkspaceSession(db, api, ws).call("fetch_dependencies", args, row);
  const stored = JSON.parse((await db.get(db.k.selectFrom("workspace_calls").select("result").where("id", "=", row)))!.result!) as { infra?: boolean; layer?: string };
  return { r, stored };
};

test("fetch_dependencies refuses without a crate mirror and returns the Cargo.lock diff through one", async () => {
  const plain = await workspace("plain");
  const no = await call(plain, {});
  assert.ok(no.isError && /no crate mirror/.test(no.text), no.text);
  assert.equal(kube.created.length, 0, "no pod is made without a mirror");

  const ws = await workspace("mirrored");
  const r = await call(ws, {});
  assert.ok(!r.isError, r.text);
  assert.match(r.text, /\+name = "itoa"/);
  assert.equal(kube.created.length, 1);
  const pod = kube.created[0]!;
  assert.equal(pod.metadata.labels["craft.build/network"], "mirror");
  assert.equal(pod.spec.hostAliases?.[0]?.ip, "10.43.0.9");
  assert.ok(pod.spec.volumes.some((v) => v.persistentVolumeClaim?.claimName === `ws-${ws}`), "the pod mounts the workspace's volume");
  assert.equal(kube.live.size, 0, "the fetch pod is deleted afterwards");
});

test("a fetch the crate mirror failed is marked as the network's failure on its row; cargo refusing the change is not", async () => {
  const ws = await workspace("mirrored");
  const ok = kube.fetchStatus;
  try {
    kube.fetchStatus = { phase: "Failed", initContainerStatuses: [{ name: "mirror-wait", state: { terminated: { exitCode: 1 } } }] };
    const down = await callRow(ws, {});
    assert.ok(down.r.isError && /crate mirror did not accept connections/.test(down.r.text), down.r.text);
    assert.equal(down.stored.infra, true);
    assert.equal(down.stored.layer, "network");
    assert.equal("infra" in down.r, false, "the session gets the text, the row keeps the mark");

    kube.fetchStatus = { phase: "Failed", containerStatuses: [{ name: "fetch", state: { terminated: { exitCode: 101 } } }] };
    const refused = await callRow(ws, {});
    assert.ok(refused.r.isError && /cargo fetch exited 101/.test(refused.r.text), refused.r.text);
    assert.equal(refused.stored.infra, undefined, "cargo's own failure is the change's");
  } finally {
    kube.fetchStatus = ok;
  }
});

test("a Node workspace's seed fetches the lockfile's packages in a fetch-class pod, then installs them offline in the workspace pod", async () => {
  const id = await workspace("plain");
  await moveWorkspace(db, id, ["ready"], "ready", { toolchain: "node-24" });
  kube.created.length = 0;
  kube.events.length = 0;
  const r = await fetchIfNeeded({ db, api, log: () => {} }, (await getWorkspace(db, id))!, base);
  assert.equal(r.state, "started", JSON.stringify(r));
  assert.equal(await seedFetchWait(db, id), null, "the fetch succeeded");
  assert.deepEqual(kube.events.map((e) => e.split(" ").slice(0, 2).join(" ")), ["exec git", "exec git", "pod fetch", "exec sh"], "package.json is compared with the base, then the fetch pod runs, the install after it");
  const pod = kube.created[0]!;
  assert.equal(pod.spec.hostAliases, undefined, "a fetch-class pod does not go through the crate mirror");
  const fetch = pod.spec.containers[0]!.command.join(" ");
  assert.match(fetch, /pnpm fetch --frozen-lockfile/);
  assert.doesNotMatch(fetch, /pnpm install/, "with package.json unchanged, nothing is resolved or installed where the network is");
  assert.match(kube.events[3]!, /pnpm install --offline --frozen-lockfile/);
  assert.doesNotMatch(kube.events[3]!, /pnpm fetch/);
});

test("a shell call made while the seed's fetch runs waits for it and returns its failure; a read does not wait", async () => {
  const id = await workspace("mirrored");
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const slow = Object.create(api) as KubeApi;
  slow.createPod = async () => {
    await gate;
    throw new Error("no room on any node");
  };
  await startSeedFetch(db, slow, (await getWorkspace(db, id))!, "/work/src");
  const queue = async (tool: string, args: object) => Number((await db.get(db.k.insertInto("workspace_calls")
    .values({ workspace_id: id, tool, args: JSON.stringify(args), state: "running", created_at: new Date().toISOString() }).returning("id")))!.id);
  const session = new WorkspaceSession(db, slow, id);
  let shellDone = false;
  const shell = session.call("shell", { command: "cargo build" }, await queue("shell", { command: "cargo build" })).finally(() => { shellDone = true; });
  await session.call("read", { path: "/work/src/Cargo.toml" }, await queue("read", { path: "/work/src/Cargo.toml" }));
  assert.equal(shellDone, false, "the read ran while the shell call still waits for the fetch");
  release();
  const r = await shell;
  assert.ok(r.isError, r.text);
  assert.match(r.text, /^not run: .*dependencies failed/);
  assert.match(r.text, /fetching the crates .* failed at seed.*no room on any node/s);
});

test("a sibling call is told at once that the seed's fetch still runs while the workspace's own call waits; a fetch past its deadline holds no call", async () => {
  const id = await workspace("mirrored");
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const slow = Object.create(api) as KubeApi;
  slow.createPod = async () => {
    await gate;
    throw new Error("no room on any node");
  };
  await startSeedFetch(db, slow, (await getWorkspace(db, id))!, "/work/src");
  const queue = async () => Number((await db.get(db.k.insertInto("workspace_calls")
    .values({ workspace_id: id, tool: "shell", args: JSON.stringify({ command: "cargo test" }), state: "running", created_at: new Date().toISOString() }).returning("id")))!.id);
  const session = new WorkspaceSession(db, slow, id);
  let ownDone = false;
  const own = session.call("shell", { command: "cargo test" }, await queue()).finally(() => { ownDone = true; });
  const sibling = await session.call("shell", { command: "cargo test" }, await queue(), { sibling: true });
  assert.ok(sibling.isError, sibling.text);
  assert.match(sibling.text, /^not run: the workspace's dependency install is still running/);
  assert.equal(ownDone, false, "the workspace's own call still waits for the fetch");

  // Past the fetch's deadline the calls that waited are told so, and later calls run as the workspace is.
  const later = () => Date.now() + 60 * 60_000;
  assert.match((await seedFetchWait(db, id, { now: later })) ?? "", /^not run: .*did not finish within \d+ min/);
  assert.equal(await seedFetchWait(db, id, { now: later }), null, "once told, a call no longer waits for a fetch past its deadline");

  release();
  assert.match((await own).text, /^not run: .*dependencies failed/);
});
