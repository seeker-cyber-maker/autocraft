// A merge GitHub blocks because a check its branch protection requires fails, where the failure is the red default branch's
// (excused), waits for that check on the default branch and is planned again on the branch's CI event. An exec into a workspace
// pod whose connection fails is the workspace layer's failure, not AutoCraft's own fault; a refused exec stays one.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { runQueue, type MergeEvent } from "../src/merge/adapter.ts";
import { parseSafeMergeArgs, refusalLine, refuseView } from "../src/merge/safe-merge.ts";
import type { CommandResult } from "../src/merge/index.ts";
import { mainMark } from "../src/merge/ci-state.ts";
import { loadFacts } from "../src/item/facts.ts";
import { installFactsDeps } from "../src/item/facts.ts";
import { reduce, reduceItem } from "../src/item/reduce.ts";
import { waitLine } from "../src/item/line.ts";
import { AUTO_RULE } from "../src/item/contract.ts";
import { createEnv } from "../src/build/envs.ts";
import { KubeError, type ExecOptions, type ExecResult, type KPod, type KubeApi } from "../src/build/kube-api.ts";
import { createWorkspace, execInWorkspace, moveWorkspace } from "../src/build/workspaces.ts";
import { HarnessFault, runTask, type SessionDeps } from "../src/task/session.ts";
import type { KindModule, Task, TaskRun } from "../src/task/contract.ts";
import { putRepos } from "./helpers/repos.ts";
import { testDatabase } from "./test-db.ts";
import { CHECK, T0, T1, world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => { current?.close(); current = null; installFactsDeps({}); });

const MAIN = "m".repeat(40);
const keys = (name: string) => JSON.stringify({ [CHECK]: { steps: [{ step: "test", keys: [`test ${name}`], targets: [], crash: false }], tests: [name], summary: null, bad: null, runId: null } });

test("a merge GitHub blocks on a required check red only where the default branch is waits for that branch and goes on with its CI event", async () => {
  const n = 11;
  const w = (current = await (await world()).repo());
  installFactsDeps({ freshness: async () => ({ fresh: true }), sensitive: async () => [] });
  await w.pr(n);
  await w.db.prepare("UPDATE items SET base_ref = 'main' WHERE repo = 'app' AND number = ?").run(n);
  await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, accepted_head, wait_kind, wait_ref, wait_since, merge_head, merge_mode, merge_queued_at, updated_at)
    VALUES ('app', ?, 'pr', 'waiting', 'merge', ?, ?, ?, 'ci', 'queue:app', ?, ?, 'direct', ?, ?)`).run(n, AUTO_RULE, T0, `sha${n}`, T0, `sha${n}`, T0, T0);
  await w.db.prepare(`INSERT INTO tasks (repo, number, kind, scope, pushes, trigger, head_at_start, state, outcome, created_at, ended_at)
    VALUES ('app', ?, 'review', 'final', 0, '{}', ?, 'done', 'replied', ?, ?)`).run(n, `sha${n}`, T0, T0);
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();
  // The default branch is red at MAIN with parser::empty, and the PR's required check fails with the same test.
  await w.db.prepare(`INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, first_seen_at, state_changed_at, updated_at) VALUES ('app', ?, 'main', 'red', ?, ?, ?, ?, ?)`)
    .run(MAIN, JSON.stringify([{ name: CHECK }]), JSON.stringify([{ name: CHECK, state: "failure" }]), T0, T0, T0);
  await w.db.prepare("INSERT INTO main_ci_failures (repo, head_sha, state, keys, reason, read_at) VALUES ('app', ?, 'read', ?, NULL, ?)").run(MAIN, keys("parser::empty"), T1);
  await w.db.prepare("INSERT INTO pr_head_failures (repo, head_sha, state, keys, reason, read_at) VALUES ('app', ?, 'read', ?, NULL, ?)").run(`sha${n}`, keys("parser::empty"), T1);
  w.gh.live(n, { ci: "failure", mergeState: "BLOCKED" });

  // The built-in merge command as GitHub answers it: BLOCKED, because branch protection requires the failing check.
  const blocked = async (_cmd: string, args: string[]): Promise<CommandResult> => {
    const a = parseSafeMergeArgs(args)!;
    const r = refuseView({ state: "OPEN", isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED", headRefOid: `sha${n}`, statusCheckRollup: [{ name: CHECK, status: "COMPLETED", conclusion: "FAILURE" }] }, a.allow, a.allowFailed)!;
    return { code: 1, stdout: `${refusalLine(r)}\n`, stderr: `safe-merge: REFUSED ${a.repo}#${a.pr}: ${r.why}` };
  };
  const events: MergeEvent[] = [];
  await runQueue(w.db, "app", { id: 1, resumes: 0 }, { merge: { ...w.gh.mergeDeps(), run: blocked }, batch: w.gh.batchDeps(), log: () => {}, apply: async (e) => { events.push(e); } });
  const refused = events.find((e) => e.kind === "refused");
  assert.ok(refused?.kind === "refused", "GitHub refused the merge");
  assert.equal(refused.main, mainMark({ head_sha: MAIN, state: "red" }), "judged against the default branch as it reads now");
  assert.deepEqual(refused.required, [CHECK], "names the required check");

  const item = { repo: "app", number: n };
  const waiting = await reduceItem(w.db, { item, at: T1, kind: "merge-event", event: refused });
  assert.ok(waiting.next.type === "wait" && waiting.next.wait.kind === "ci" && waiting.next.wait.ref === "main:app", `waits on the default branch: ${waiting.next.why}`);
  const line = waitLine(waiting.next.wait);
  assert.ok(line.includes(CHECK) && line.includes("GitHub requires"), `the line names the check GitHub requires: ${line}`);

  const green = "g".repeat(40);
  await w.db.prepare(`INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, first_seen_at, state_changed_at, updated_at) VALUES ('app', ?, 'main', 'green', '[]', '[]', ?, ?, ?)`).run(green, T1, T1, T1);
  const after = (await reduce(w.db, { kind: "main-ci", repo: "app", head: green, red: false, failing: [], at: T1, keys: [{ kind: "ci", ref: "main:app" }] })).find((r) => r.item.number === n);
  assert.ok(after, "the main-ci event re-plans the item");
  assert.ok(!(after.next.type === "wait" && after.next.wait.kind === "ci" && after.next.wait.detail.refused), `the refusal no longer holds it: ${after.next.why}`);
  const facts = await loadFacts(w.db, item, T1);
  assert.ok(facts?.kind === "pr" && facts.merge.refused === null, "the refusal no longer counts once the default branch moved");
});

test("an exec whose connection to the workspace pod fails ends the run on the workspace layer; a refused exec is AutoCraft's own fault", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  await createEnv(db, { id: "kube", label: "Kube", kind: "kubernetes", slots: 2, settings: { image: "autocraft:test" } }, "op");
  await db.script("INSERT INTO tracked_repos (name, pipeline) VALUES ('demo', 1)");
  await putRepos(db, { name: "demo" });
  const wsId = await createWorkspace(db, { repo: "demo", baseSha: "1".repeat(40), envId: "kube", owner: "test" });
  await moveWorkspace(db, wsId, ["requested"], "ready", { pod: `ws-${wsId}`, pvc: `ws-${wsId}`, base_commit: "1".repeat(40) });
  let fail = new KubeError(0, `exec in ws-${wsId}: connect timed out`);
  const api = {
    listPods: async (): Promise<KPod[]> => [{ metadata: { name: `ws-${wsId}`, labels: { "craft.build/workspace": String(wsId) } }, status: { phase: "Running" } } as KPod],
    exec: async (_ns: string, _pod: string, _c: string, _argv: string[], _o: ExecOptions): Promise<ExecResult> => { throw fail; },
  } as unknown as KubeApi;

  const item = { repo: "demo", number: 7 };
  const task: Task = {
    id: 1, item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: "1".repeat(40),
    state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt: T0, endedAt: null,
  };
  const run = (id: number): TaskRun => ({ id, taskId: 1, try: id, runner: { login: "maintainer", helper: null }, callId: null, workspaceId: null, claimedAt: T0, endedAt: null, end: null, gate: [], turns: 0, cost: 0, transcript: null });
  const kind: KindModule = { kind: "review", seed: () => ({ at: "head", ref: null }), prompt: () => "review", scopeSentence: () => "", end: () => ({ end: "outcome", outcome: "replied", result: { summary: "" } }) };
  const deps: SessionDeps = {
    turn: async () => { throw new Error("no turn runs"); },
    workspace: {
      workspaceFor: async (_db, s) => ({ id: String(wsId), repo: s.item.repo, head: "1".repeat(40) }),
      // Placing the inputs execs into the pod, as the real workspace layer does.
      placeInputs: async () => { await execInWorkspace(db, api, wsId, ["true"], { maxOut: 1024, timeoutMs: 1000 }); },
      readChange: async () => { throw new Error("no change"); },
      releaseWorkspace: async () => {},
    },
    gate: async () => { throw new Error("no gate"); },
    recordGate: async () => {},
    taskState: async () => "running",
    inputs: {
      item: async () => ({ title: "t", body: "", comments: [] }), parts: async () => [], question: async () => null,
      prDiff: async () => ({ ok: true, text: "" }), ciLogs: async () => [], ownerStatements: async () => [], quiet: async () => false,
    },
  };
  const end = await runTask(db, task, run(1), kind, deps);
  assert.ok(end.end === "infra" && end.layer === "workspace", `a connect failure is the workspace's: ${JSON.stringify(end)}`);
  fail = new KubeError(403, `exec in ws-${wsId}: forbidden`);
  await assert.rejects(runTask(db, task, run(2), kind, deps), HarnessFault, "a refused exec stays AutoCraft's own fault");
  await t.close();
});
