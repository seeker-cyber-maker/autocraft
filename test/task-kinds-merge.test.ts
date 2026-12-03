// The harness merge kinds (design 3.3) on a real git clone: a clean update is pushed as a merge commit with no model call; a
// conflicting update fails its try, naming the files; a conflict task seeds the item session at the merge commit with markers,
// sends markers left behind back to the session, and pushes the resolved tree as the merge commit. Through the reducer, a
// failed update on a conflicting PR starts `conflict` and asks nothing; a question these kinds report must read as commands.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EMPTY_TREE, exec, Git } from "../src/github/git.ts";
import { gate, type GateDeps } from "../src/task/gate.ts";
import type { GateInput, SessionReport, Task, TaskRun } from "../src/task/contract.ts";
import type { SessionDeps, TurnRequest } from "../src/task/session.ts";
import type { Seed, WorkspaceDeps } from "../src/task/workspace.ts";
import { resolvedRef, runConflict } from "../src/task/kinds/conflict.ts";
import { runCiFix } from "../src/task/kinds/ci-fix.ts";
import type { TreeReader } from "../src/task/protected.ts";
import { reportEnd, runUpdate, type MergeSide } from "../src/task/kinds/update.ts";
import type { Facts, ItemKey } from "../src/item/contract.ts";
import { recheckItem, reduceItem, type ReduceDeps } from "../src/item/reduce.ts";
import { ownEdges, reviewFacts } from "../src/item/facts.ts";
import { loadItemRow, openQuestion } from "../src/data/item/index.ts";
import { endsWithoutProgress, insertTask, moveTask, stopsOfRuns, tasksOf, triesAt } from "../src/data/task/index.ts";
import { carFixesAt, resolutionAt } from "../src/data/landing/index.ts";
import { connectDb, type Db } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { testDatabase } from "./test-db.ts";

const item = { repo: "demo", number: 7 };
const who = { name: "Test", email: "test@invalid" };

async function repo(root: string) {
  const git = new Git(exec, root, "demo");
  await git.init();
  const commit = async (files: Record<string, string>, parents: string[]): Promise<string> => {
    const tree = await git.withFiles(EMPTY_TREE, Object.entries(files).map(([path, content]) => ({ path, mode: "100644", content })), join(root, `index-${Math.random()}`));
    return await git.commitMerge(tree, parents, "c\n", who);
  };
  const base = await commit({ "a.txt": "one\ntwo\nthree\n", "b.txt": "x\n" }, []);
  const main = await commit({ "a.txt": "ONE\ntwo\nthree\n", "b.txt": "x\n" }, [base]);
  const clean = await commit({ "a.txt": "one\ntwo\nthree\n", "b.txt": "y\n" }, [base]);
  const conflicting = await commit({ "a.txt": "uno\ntwo\nthree\n", "b.txt": "y\n" }, [base]);
  const side = (head: string): MergeSide => ({ git, head, defaultBranch: "main", defaultHead: main });
  return { git, main, clean, conflicting, side };
}

const task = (kind: Task["kind"], head: string): Task => ({
  id: 1, item, kind, scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: head,
  state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null,
  createdAt: "2026-01-01T00:00:00Z", endedAt: null,
});
const run: TaskRun = {
  id: 1, taskId: 1, try: 1, runner: { login: "maintainer", helper: null }, callId: null, workspaceId: null, claimedAt: "2026-01-01T00:00:00Z",
  endedAt: null, end: null, gate: [], turns: 0, cost: 0, transcript: null,
};

/** The rows the gate's lease reads: task 1 running at `head`, and an item a maintainer approved for merge at that head. */
async function leased(db: Db, kind: Task["kind"], head: string): Promise<void> {
  await db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, accepted_head, updated_at)
    VALUES ('demo', 7, 'pr', 'working', 'merge', 'maintainer', ?, ?, ?)`).run(run.claimedAt, head, run.claimedAt);
  await db.prepare("INSERT INTO tasks (id, repo, number, kind, pushes, state, head_at_start, created_at) VALUES (1, 'demo', 7, ?, 1, 'running', ?, ?)")
    .run(kind, head, run.claimedAt);
}

function gateSeams(checked: GateInput[], pushed: GateInput[], tree: TreeReader): GateDeps {
  return {
    tree: async () => tree,
    lint: async () => [],
    pushCheck: async (i) => { checked.push(i); return []; },
    push: async (i) => { pushed.push(i); return { ok: true, head: i.commit }; },
    licences: async () => new Map(),
    npmLicences: async () => new Map(),
  };
}

test("a clean update needs no model and pushes a merge commit; a conflict fails the update try; a refused push or lint is no fault of AutoCraft's own", async () => {
  const root = mkdtempSync(join(tmpdir(), "merge-kinds-"));
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const r = await repo(root);
    await putRepos(db, { name: "demo" });
    await db.prepare("INSERT INTO items (repo, number, kind, state, title, body, head_oid, head_repo) VALUES ('demo', 7, 'pr', 'OPEN', 't', 'b', ?, 'storytold/demo')").run(r.clean);
    await leased(db, "update", r.clean);
    const checked: GateInput[] = [], pushed: GateInput[] = [];
    const deps = { gate: gateSeams(checked, pushed, r.git), recordGate: async () => {}, identity: async () => who };

    const end = await runUpdate(db, task("update", r.clean), run, { ...deps, source: async () => r.side(r.clean) });
    assert.equal(end.end === "outcome" && end.outcome, "pushed");
    assert.equal(checked.length, 0, "a clean merge runs no push check");
    assert.equal(pushed.length, 1);
    const sha = end.end === "outcome" && end.outcome === "pushed" ? end.pushedHead! : "";
    assert.deepEqual((await r.git.must(["rev-list", "--parents", "-n1", sha])).trim().split(" ").slice(1), [r.clean, r.main], "the push is a merge of the head and the default branch");
    assert.equal(await r.git.must(["cat-file", "blob", `${sha}:a.txt`]), "ONE\ntwo\nthree\n");

    const conflict = await runUpdate(db, task("update", r.conflicting), run, { ...deps, source: async () => r.side(r.conflicting) });
    assert.equal(conflict.end === "outcome" && conflict.outcome, "failed");
    assert.match(conflict.end === "outcome" && conflict.outcome === "failed" ? conflict.why : "", /a\.txt/);
    assert.equal(pushed.length, 1, "a conflicting update pushes nothing");

    // GitHub denies the push for good. On a branch in the repo itself (a missing permission of the app) a person is asked; a fork's
    // branch leaves the merge to a batch. A lint failure of the merged tree is a work failure.
    const deny = { ...deps, gate: { ...deps.gate, push: async () => ({ ok: false as const, detail: "no permission", denied: true as const }) }, source: async () => r.side(r.clean) };
    const own = await runUpdate(db, task("update", r.clean), run, deny);
    assert.ok(own.end === "outcome" && own.outcome === "failed" && own.cannot?.rule === "cannot-push", "a refusal in the repo itself asks a person");
    await putRepos(db, { name: "demo" });
    await db.prepare("UPDATE items SET head_repo = 'someone/demo', maintainer_can_modify = 1 WHERE number = 7").run();
    const denied = await runUpdate(db, task("update", r.clean), run, deny);
    assert.ok(denied.end === "outcome" && denied.outcome === "nothing-to-do" && denied.result.landing?.why === "push-denied", "a push a fork's branch refuses for good leaves the merge to a batch");
    const lint = await runUpdate(db, task("update", r.clean), run, { ...deps, gate: { ...deps.gate, lint: async () => [{ step: "lint", code: "clippy", detail: "unused import" }] }, source: async () => r.side(r.clean) });
    assert.ok(lint.end === "outcome" && lint.outcome === "failed" && !lint.own && !lint.cannot);
  } finally {
    await t.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("on a fork's branch, an update or conflict whose merge brings in workflow changes pushes nothing and runs no model", async () => {
  const root = mkdtempSync(join(tmpdir(), "merge-kinds-"));
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const git = new Git(exec, root, "demo");
    await git.init();
    const commit = async (files: Record<string, string>, parents: string[]): Promise<string> => {
      const tree = await git.withFiles(EMPTY_TREE, Object.entries(files).map(([path, content]) => ({ path, mode: "100644", content })), join(root, `index-${Math.random()}`));
      return await git.commitMerge(tree, parents, "c\n", who);
    };
    const ci = ".github/workflows/ci.yml";
    const base = await commit({ "a.txt": "one\n", "b.txt": "x\n", [ci]: "v1\n" }, []);
    const main = await commit({ "a.txt": "ONE\n", "b.txt": "x\n", [ci]: "v2\n" }, [base]);
    const clean = await commit({ "a.txt": "one\n", "b.txt": "y\n", [ci]: "v1\n" }, [base]);
    const conflicting = await commit({ "a.txt": "uno\n", "b.txt": "y\n", [ci]: "v1\n" }, [base]);
    const side = (head: string): MergeSide => ({ git, head, defaultBranch: "main", defaultHead: main });
    await putRepos(db, { name: "demo" });
    await db.prepare("INSERT INTO items (repo, number, kind, state, title, body, head_oid, head_repo) VALUES ('demo', 7, 'pr', 'OPEN', 't', 'b', ?, 'storytold/demo')").run(clean);
    await leased(db, "update", clean);
    const checked: GateInput[] = [], pushed: GateInput[] = [];
    const deps = { gate: gateSeams(checked, pushed, git), recordGate: async () => {}, identity: async () => who };

    const onFork = async () => ({ fork: true, editsOff: false, app: true });
    const end = await runUpdate(db, task("update", clean), run, { ...deps, source: async () => side(clean), branch: onFork });
    assert.ok(end.end === "outcome" && end.outcome === "nothing-to-do");
    assert.equal(end.result.landing?.why, "fork-workflows");
    assert.match(end.result.landing?.detail ?? "", /ci\.yml/);
    assert.equal(pushed.length, 0);
    const same = await runUpdate(db, task("update", clean), run, { ...deps, source: async () => side(clean), branch: async () => ({ fork: false, editsOff: false, app: true }) });
    assert.equal(same.end === "outcome" && same.outcome, "pushed", "a branch in the repo itself takes the merge");

    const session = { turn: async () => { throw new Error("no model runs"); } } as unknown as SessionDeps;
    const conflict = await runConflict(db, task("conflict", conflicting), run, { ...deps, session, source: async () => side(conflicting), branch: onFork });
    assert.ok(conflict.end === "outcome" && conflict.outcome === "nothing-to-do" && conflict.result.landing?.why === "fork-workflows");
    assert.equal(pushed.length, 1);
  } finally {
    await t.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a ci-fix on a fork's branch, seeded at a merge that brings in workflow changes, pushes its change on the head alone", async () => {
  const root = mkdtempSync(join(tmpdir(), "merge-kinds-"));
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const git = new Git(exec, root, "demo");
    await git.init();
    const commit = async (files: Record<string, string>, parents: string[]): Promise<string> => {
      const tree = await git.withFiles(EMPTY_TREE, Object.entries(files).map(([path, content]) => ({ path, mode: "100644", content })), join(root, `index-${Math.random()}`));
      return await git.commitMerge(tree, parents, "c\n", who);
    };
    const ci = ".github/workflows/ci.yml";
    const base = await commit({ "a.txt": "one\n", "b.txt": "x\n", [ci]: "v1\n" }, []);
    const main = await commit({ "a.txt": "ONE\n", "b.txt": "x\n", [ci]: "v2\n" }, [base]);
    const head = await commit({ "a.txt": "one\n", "b.txt": "y\n", [ci]: "v1\n" }, [base]);
    await putRepos(db, { name: "demo" });
    await db.prepare("INSERT INTO items (repo, number, kind, state, title, body, head_oid, head_repo) VALUES ('demo', 7, 'pr', 'OPEN', 't', 'b', ?, 'storytold/demo')").run(head);
    // The session's edit of the merged tree: first b.txt, which the head has as the merge does; then a.txt, which the merge changed.
    const edits: Record<string, string>[] = [{ "b.txt": "z\n" }, { "a.txt": "ONE!\n" }];
    const seeds: Seed[] = [], gated: GateInput[] = [];
    const workspace: WorkspaceDeps = {
      async workspaceFor(_db, s, seed) { seeds.push(seed); return { id: "1", repo: s.item.repo, head: seed.ref! }; },
      async placeInputs() {},
      async readChange(_db, _ws, seedRef) {
        const files = Object.entries(edits.shift()!).map(([path, content]) => ({ path, mode: "100644", content }));
        const tree = await git.withFiles(`${seedRef}^{tree}`, files, join(root, `index-${Math.random()}`));
        return { commit: await git.commit(tree, seedRef, "fix\n", who), diff: [] };
      },
      async releaseWorkspace() {},
    };
    const session: SessionDeps = {
      async turn() { return { callId: "1", report: { outcome: "pushed", summary: "Fix the test" } satisfies SessionReport, cost: 0 }; },
      taskState: async () => "running",
      workspace,
      recordGate: async () => {},
      gate: async (_d, input) => { gated.push(input); return { pass: true, head: input.commit, steps: [] }; },
      inputs: {
        item: async () => ({ title: "t", body: "", comments: [] }), parts: async () => [], question: async () => null,
        prDiff: async () => ({ ok: true, text: "" }), ciLogs: async () => [], ownerStatements: async () => [],
      },
    };
    const fixTask: Task = { ...task("ci-fix", head), trigger: { failingChecks: ["test"], failingTests: ["t1"] } };
    const deps = {
      session, identity: async () => who, branch: async () => ({ fork: true, editsOff: false, app: true }),
      tested: async () => ({ merge: true, base: null }), source: async () => ({ git, head, defaultBranch: "main", defaultHead: main }),
    };

    const end = await runCiFix(db, fixTask, run, deps);
    assert.equal(seeds[0]!.at, "merge-commit", "the session works on the tree CI tested");
    assert.ok(end.end === "outcome" && end.outcome === "pushed");
    const sha = gated[0]!.commit;
    assert.equal(gated[0]!.base, head);
    assert.equal(gated[0]!.parents, undefined, "the gate judges the commit against the head alone");
    assert.deepEqual((await git.must(["rev-list", "--parents", "-n1", sha])).trim().split(" ").slice(1), [head]);
    assert.equal(await git.must(["cat-file", "blob", `${sha}:b.txt`]), "z\n");
    assert.equal(await git.must(["cat-file", "blob", `${sha}:${ci}`]), "v1\n", "none of the default branch's workflow changes is pushed");

    const failed = await runCiFix(db, fixTask, run, deps);
    assert.ok(failed.end === "outcome" && failed.outcome === "failed");
    assert.match(failed.why, /does not apply cleanly.*a\.txt/);
    assert.equal(gated.length, 1);
  } finally {
    await t.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a conflict starts a session at the merge commit and pushes the resolved merge", async () => {
  const root = mkdtempSync(join(tmpdir(), "merge-kinds-"));
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const r = await repo(root);
    await putRepos(db, { name: "demo" });
    await db.prepare("INSERT INTO items (repo, number, kind, state, title, body, head_oid, head_repo) VALUES ('demo', 7, 'pr', 'OPEN', 't', 'b', ?, 'storytold/demo')").run(r.conflicting);
    await leased(db, "conflict", r.conflicting);
    const seeds: Seed[] = [];
    const resolutions = ["<<<<<<< ours\nuno\n=======\nONE\n>>>>>>> theirs\ntwo\nthree\n", "uno\ntwo\nthree\n"];
    const workspace: WorkspaceDeps = {
      async workspaceFor(_db, s, seed) { seeds.push(seed); return { id: "1", repo: s.item.repo, head: seed.ref! }; },
      async placeInputs() {},
      async readChange(_db, _ws, base) {
        // The pod's tree after the session's edit, committed on the seed as the real reader does.
        const tree = await r.git.withFiles(`${base}^{tree}`, [{ path: "a.txt", mode: "100644", content: resolutions.shift()! }], join(root, `index-${Math.random()}`));
        return { commit: await r.git.commit(tree, base, "resolved\n", who), diff: [{ path: "a.txt", status: "modified", patch: "diff --git a/a.txt b/a.txt\n" }] };
      },
      async releaseWorkspace() {},
    };
    const turns: TurnRequest[] = [];
    const session: SessionDeps = {
      async turn(o) { turns.push(o); return { callId: String(turns.length), report: { outcome: "pushed", summary: "Resolve a.txt" } satisfies SessionReport, cost: 0 }; },
      taskState: async () => "running",
      workspace,
      recordGate: async () => {},
      inputs: {
        item: async () => ({ title: "Spanish numbers", body: "", comments: [] }), parts: async () => [], question: async () => null,
        prDiff: async () => ({ ok: true, text: "diff --git a/a.txt b/a.txt\n" }), ciLogs: async () => [], ownerStatements: async () => [],
      },
    };
    const checked: GateInput[] = [], pushed: GateInput[] = [];
    const end = await runConflict(db, task("conflict", r.conflicting), run, {
      session, gate: gateSeams(checked, pushed, r.git), identity: async () => who, source: async () => r.side(r.conflicting),
    });

    assert.equal(seeds[0]!.at, "merge-commit");
    const seed = seeds[0]!.ref!;
    assert.deepEqual((await r.git.must(["rev-list", "--parents", "-n1", seed])).trim().split(" ").slice(1), [r.conflicting, r.main]);
    assert.match(await r.git.must(["cat-file", "blob", `${seed}:a.txt`]), /^<{7} /m, "the session is seeded with the conflict markers");
    assert.match(turns[0]!.prompt, /- a\.txt/, "the prompt names the conflicted file");
    assert.equal(turns.length, 2, "markers left behind go back to the session");
    assert.match(turns[1]!.prompt, /conflict marker/);
    assert.equal(checked.length, 1, "the push check runs only on a resolution without markers");
    assert.match(checked[0]!.scopeSentence, /own change is the same/);
    assert.match(checked[0]!.scopeSentence, /\+uno/, "the push check sees how the PR's own change differs");

    assert.equal(end.end === "outcome" && end.outcome, "pushed");
    const sha = end.end === "outcome" && end.outcome === "pushed" ? end.pushedHead! : "";
    assert.equal(sha, pushed[0]!.commit);
    assert.deepEqual((await r.git.must(["rev-list", "--parents", "-n1", sha])).trim().split(" ").slice(1), [r.conflicting, r.main], "the markers never reach the branch");
    assert.equal(await r.git.must(["cat-file", "blob", `${sha}:a.txt`]), "uno\ntwo\nthree\n");
  } finally {
    await t.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a conflict resolved for a batch passes the same gate and goes to AutoCraft's own branch, as does one the PR's branch refuses; nothing reaches the PR's branch", async () => {
  const root = mkdtempSync(join(tmpdir(), "merge-kinds-"));
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const r = await repo(root);
    await putRepos(db, { name: "demo" });
    await db.prepare("INSERT INTO items (repo, number, kind, state, title, body, head_oid, head_repo) VALUES ('demo', 7, 'pr', 'OPEN', 't', 'b', ?, 'storytold/demo')").run(r.conflicting);
    await leased(db, "conflict", r.conflicting);
    const workspace: WorkspaceDeps = {
      async workspaceFor(_db, s, seed) { return { id: "1", repo: s.item.repo, head: seed.ref! }; },
      async placeInputs() {},
      async readChange(_db, _ws, base) {
        const tree = await r.git.withFiles(`${base}^{tree}`, [{ path: "a.txt", mode: "100644", content: "uno\ntwo\nthree\n" }], join(root, `index-${Math.random()}`));
        return { commit: await r.git.commit(tree, base, "resolved\n", who), diff: [{ path: "a.txt", status: "modified", patch: "diff --git a/a.txt b/a.txt\n" }] };
      },
      async releaseWorkspace() {},
    };
    const session: SessionDeps = {
      async turn() { return { callId: "1", report: { outcome: "pushed", summary: "Resolve a.txt" } satisfies SessionReport, cost: 0 }; },
      taskState: async () => "running", workspace, recordGate: async () => {},
      inputs: {
        item: async () => ({ title: "Spanish numbers", body: "", comments: [] }), parts: async () => [], question: async () => null,
        prDiff: async () => ({ ok: true, text: "diff --git a/a.txt b/a.txt\n" }), ciLogs: async () => [], ownerStatements: async () => [],
      },
    };
    const checked: GateInput[] = [], pushed: GateInput[] = [];
    const kept: GateInput[] = [];
    const resolutionPush = async (_db: unknown, i: GateInput) => { kept.push(i); return { ok: true as const, head: i.commit, remote: "acme/demo", branch: "autocraft/resolved-7" }; };
    const forBatch = (head: string): Task => ({ ...task("conflict", head), trigger: { batchResolve: true } });
    const end = await runConflict(db, forBatch(r.conflicting), run, { session, gate: gateSeams(checked, pushed, r.git), resolutionPush, identity: async () => who, source: async () => r.side(r.conflicting) });

    assert.equal(pushed.length, 0, "nothing is pushed to the PR's branch");
    assert.equal(kept.length, 1, "the resolution is pushed to AutoCraft's own branch");
    assert.ok(end.end === "outcome" && end.outcome === "pushed" && !end.pushedHead && end.result.resolution?.remote === "acme/demo" && end.result.resolution.branch === "autocraft/resolved-7");
    assert.equal(checked.length, 1, "the resolution passed the push check");
    assert.ok(end.end === "outcome" && end.outcome === "pushed" && end.result.resolution);
    const sha = end.result.resolution.commit!;
    assert.equal(end.result.resolution.base, r.main);
    assert.equal((await r.git.must(["rev-parse", resolvedRef(7)])).trim(), sha, "the resolution is kept where the batch builds");
    assert.deepEqual((await r.git.must(["rev-list", "--parents", "-n1", sha])).trim().split(" ").slice(1), [r.conflicting, r.main]);
    assert.equal(await r.git.must(["cat-file", "blob", `${sha}:a.txt`]), "uno\ntwo\nthree\n");
    assert.equal((await resolutionAt(db, { repo: "demo", number: 7 }, r.conflicting))?.commit, sha, "the batch finds the resolution for the head");



    const clean = await runConflict(db, forBatch(r.clean), run, { session, gate: gateSeams(checked, pushed, r.git), resolutionPush, identity: async () => who, source: async () => r.side(r.clean) });
    assert.ok(clean.end === "outcome" && clean.outcome === "nothing-to-do" && clean.result.resolution?.commit === null, "a clean merge leaves the head as it is to the batch");
    assert.equal(endsWithoutProgress({ kind: "conflict", scope: null, pushes: true }, "nothing-to-do", clean.result), false, "it is no failed try");

    // A plain conflict task on a fork that allows no edits by maintainers pushes nothing and runs no model: the refusal is the head's
    // landing, and the resolution is made on AutoCraft's side next. One whose push GitHub refuses for good asks nobody either.
    await putRepos(db, { name: "demo" });
    await db.prepare("UPDATE items SET head_repo = 'someone/demo', maintainer_can_modify = 0 WHERE number = 7").run();
    const editsOff = await runConflict(db, task("conflict", r.conflicting), run, { session, gate: gateSeams(checked, pushed, r.git), resolutionPush, identity: async () => who, source: async () => r.side(r.conflicting) });
    assert.ok(editsOff.end === "outcome" && editsOff.outcome === "nothing-to-do" && editsOff.result.landing?.why === "push-denied");
    assert.equal(checked.length, 1, "no session ran");
    const deny: GateDeps = { ...gateSeams(checked, pushed, r.git), push: async () => ({ ok: false, denied: true, detail: "the fork does not allow edits by maintainers" }) };
    await db.prepare("UPDATE items SET maintainer_can_modify = 1 WHERE number = 7").run();
    const refused = await runConflict(db, task("conflict", r.conflicting), run, { session, gate: deny, resolutionPush, identity: async () => who, source: async () => r.side(r.conflicting) });
    assert.ok(refused.end === "outcome" && refused.outcome === "nothing-to-do" && refused.result.landing?.why === "push-denied" && !refused.result.resolution);
    assert.equal(kept.length, 1);

    // GitHub refusing AutoCraft's own branch for good (a ruleset on autocraft/* branches) fails the try, which counts towards
    // asking a person, instead of a retry that runs the session again forever.
    const ruleset = async () => ({ ok: false as const, denied: true as const, detail: "GitHub refused the push of autocraft/resolved-7" });
    const ownRefused = await runConflict(db, forBatch(r.conflicting), run, { session, gate: gateSeams(checked, pushed, r.git), resolutionPush: ruleset, identity: async () => who, source: async () => r.side(r.conflicting) });
    assert.ok(ownRefused.end === "outcome" && ownRefused.outcome === "failed" && !ownRefused.cannot && !ownRefused.own);
  } finally {
    await t.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a car's CI fix goes to AutoCraft's own branch with production-shaped deps: the session's gate never pushes to the PR's branch", async () => {
  const root = mkdtempSync(join(tmpdir(), "merge-kinds-"));
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const r = await repo(root);
    const tipTree = await r.git.withFiles(`${r.main}^{tree}`, [{ path: "b.txt", mode: "100644", content: "y\n" }], join(root, `index-${Math.random()}`));
    // The car: the PR's head merged onto the default branch, the PR the car's last.
    const tip = await r.git.commitMerge(tipTree, [r.main, r.clean], "Merge pull request #7\n", who);
    await putRepos(db, { name: "demo" });
    await db.prepare("INSERT INTO items (repo, number, kind, state, title, body, head_oid, head_repo) VALUES ('demo', 7, 'pr', 'OPEN', 't', 'b', ?, 'storytold/demo')").run(r.clean);
    await leased(db, "ci-fix", r.clean);
    const workspace: WorkspaceDeps = {
      async workspaceFor(_db, s, seed) { return { id: "1", repo: s.item.repo, head: seed.ref! }; },
      async placeInputs() {},
      async readChange(_db, _ws, base) {
        const tree = await r.git.withFiles(`${base}^{tree}`, [{ path: "gen.txt", mode: "100644", content: "both\n" }], join(root, `index-${Math.random()}`));
        return { commit: await r.git.commit(tree, base, "fix\n", who), diff: [{ path: "gen.txt", status: "added", patch: "diff --git a/gen.txt b/gen.txt\n" }] };
      },
      async releaseWorkspace() {},
    };
    const checked: GateInput[] = [], pushed: GateInput[] = [], kept: GateInput[] = [];
    const seams = gateSeams(checked, pushed, r.git);
    // As src/runner/core-steps.ts runs a kind: the session's gate is the whole gate, whose push goes to the PR's branch.
    const session: SessionDeps = {
      async turn() { return { callId: "1", report: { outcome: "pushed", summary: "Regenerate gen.txt" } satisfies SessionReport, cost: 0 }; },
      taskState: async () => "running", workspace, recordGate: async () => {},
      gate: (d, input) => gate(d, input, seams),
      inputs: {
        item: async () => ({ title: "t", body: "", comments: [] }), parts: async () => [], question: async () => null,
        prDiff: async () => ({ ok: true, text: "" }), ciLogs: async () => [], ownerStatements: async () => [],
      },
    };
    const carFixPush = async (_db: unknown, i: GateInput) => { kept.push(i); return { ok: true as const, head: i.commit, remote: "acme/demo", branch: "autocraft/car-fix-7" }; };
    const fixTask: Task = { ...task("ci-fix", r.clean), trigger: { failingChecks: ["docs"], failingTests: ["check:docs"], ciAt: tip, carFix: { car: 3, tip, base: r.main } } };
    const end = await runCiFix(db, fixTask, run, { session, gate: seams, carFixPush, source: async () => r.side(r.clean) });
    assert.equal(pushed.length, 0, "nothing is pushed to the PR's branch");
    assert.equal(kept.length, 1, "the fix goes to AutoCraft's own branch");
    assert.ok(end.end === "outcome" && end.outcome === "pushed" && !end.pushedHead && end.result.carFix?.branch === "autocraft/car-fix-7", "no pushed head of the PR");
    const fix = end.end === "outcome" && end.outcome === "pushed" ? end.result.carFix!.commit : "";
    assert.equal((await r.git.must(["rev-parse", `${fix}^1`])).trim(), tip, "the fix is a commit on the car's tip");
    assert.equal((await carFixesAt(db, item, r.clean))[0]?.commit, fix, "the car builder finds the fix for the PR's head");
  } finally {
    await t.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a conflicting PR whose update fails starts a conflict task and asks nothing", async () => {
  const db = await connectDb(":memory:");
  const T0 = "2026-11-29T10:00:00.000Z";
  const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString();
  const pr: ItemKey = { repo: "org/app", number: 1 };
  const runs = new Map<number, TaskRun>();
  const route = { first: null, ready: true };
  const deps: Partial<ReduceDeps> = {
    itemKindOf: async () => "pr",
    loadRun: async (_db, id) => structuredClone(runs.get(id) ?? null),
    taskStops: async (_db, taskId, ex) => stopsOfRuns([...runs.values()].filter((r) => r.taskId === taskId), ex),
    emit: async () => {},
    loadFacts: async (db, item, now) => {
      const row = await loadItemRow(db, item);
      if (!row) return null;
      const head = "h1";
      const tasks = await tasksOf(db, item);
      const live = tasks.filter((t) => t.state === "queued" || t.state === "running");
      const pushing = live.find((t) => t.pushes);
      return {
        kind: "pr", item, row, now, question: await openQuestion(db, item),
        live: { pushing: pushing ? { task: pushing, claimed: pushing.state === "running" } : null, readOnly: live.filter((t) => !t.pushes).map((t) => ({ task: t, claimed: t.state === "running" })) },
        tries: await triesAt(db, item, head, row.triesSince),
        runner: { review: route, fix: route, "ci-fix": route, conflict: route, implement: route, do: route }, ownRunners: {}, repins: {},
        pods: { workspace: true, build: true }, paused: {}, infra: {},
        github: { state: "open", draft: false, head, base: "main", defaultBranch: "main", defaultHead: null, author: "alice", authorActiveAt: null, fork: false, maintainerCanModify: true },
        landing: { to: "branch", why: null, resolution: null },
        redMain: null,
        ci: { head, state: "green", total: 1, running: 0, failing: [], failingChecks: [], failingRunIds: [], transient: false, rerunsAtHead: 0, noNewFailures: true, forkRunsAwaiting: false, forkApprovalRefused: null, touchesWorkflows: false },
        review: reviewFacts(row, head, tasks, ownEdges([], tasks)),
        merge: { batch: null, place: null, mergeable: "conflicting", inFlight: null, refused: null, approverCanWrite: true, humanRule: null, ejected: null },
      } satisfies Facts;
    },
  };
  try {
    // Approved for merge at h1 and a final review covers it: the conflict is all that stands before the merge.
    await reduceItem(db, { item: pr, at: T0, key: "comment:m1", kind: "command", by: { login: "mira", at: T0, via: "github" }, commands: [{ word: "merge", fullReview: false }], text: "merge" }, deps);
    const review = await insertTask(db, { item: pr, kind: "review", scope: "final", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: "h1" }, at(1));
    for (const t of await tasksOf(db, pr)) if (t.id !== review.id) await moveTask(db, t.id, ["queued", "running"], { state: "cancelled", at: at(1) });
    await moveTask(db, review.id, ["queued"], { state: "done", at: at(1), outcome: "replied", result: { summary: "fine" } });
    await recheckItem(db, pr, at(2), "recheck", { deps });
    const update = (await tasksOf(db, pr)).find((t) => t.kind === "update");
    assert.ok(update, "the conflict first starts the harness update");

    runs.set(901, { ...run, id: 901, taskId: update.id, runner: null, endedAt: at(3), end: { end: "outcome", outcome: "failed", why: "main does not merge cleanly: conflicts in a.txt" } });
    const r = await reduceItem(db, { item: pr, at: at(3), kind: "run-ended", taskId: update.id, runId: 901 }, deps);
    const tasks = await tasksOf(db, pr);
    assert.notEqual(r.after, "asking");
    assert.equal(await openQuestion(db, pr), null, "a conflict is no question for a person");
    assert.equal(tasks.filter((t) => t.kind === "update").length, 1, "the update is not tried again");
    assert.ok(tasks.some((t) => t.kind === "conflict" && (t.state === "queued" || t.state === "running")), "a conflict task starts");
  } finally {
    await db.close();
  }
});

test("a queued PR the train finds not merging onto a car's base gets one conflict task onto that base, and goes back to the queue once resolved", async () => {
  const db = await connectDb(":memory:");
  const T0 = "2026-11-29T10:00:00.000Z";
  const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString();
  const pr: ItemKey = { repo: "org/app", number: 2 };
  const head = "h1", base = "c".repeat(40);
  let resolution: { commit: string; base: string; at: string } | null = null;
  const route = { first: null, ready: true };
  const deps: Partial<ReduceDeps> = {
    itemKindOf: async () => "pr",
    emit: async () => {},
    loadFacts: async (db, item, now) => {
      const row = await loadItemRow(db, item);
      if (!row) return null;
      const tasks = await tasksOf(db, item);
      const live = tasks.filter((t) => t.state === "queued" || t.state === "running");
      const pushing = live.find((t) => t.pushes);
      const r = row.mergeRefused?.head === head ? row.mergeRefused : null;
      return {
        kind: "pr", item, row, now, question: await openQuestion(db, item),
        live: { pushing: pushing ? { task: pushing, claimed: pushing.state === "running" } : null, readOnly: live.filter((t) => !t.pushes).map((t) => ({ task: t, claimed: t.state === "running" })) },
        tries: await triesAt(db, item, head, row.triesSince),
        runner: { review: route, fix: route, "ci-fix": route, conflict: route, implement: route, do: route }, ownRunners: {}, repins: {},
        pods: { workspace: true, build: true }, paused: {}, infra: {},
        github: { state: "open", draft: false, head, base: "main", defaultBranch: "main", defaultHead: null, author: "alice", authorActiveAt: null, fork: false, maintainerCanModify: true },
        landing: resolution ? { to: "own-side", why: null, resolution } : { to: "branch", why: null, resolution: null },
        redMain: null,
        ci: { head, state: "green", total: 1, running: 0, failing: [], failingChecks: [], failingRunIds: [], transient: false, rerunsAtHead: 0, noNewFailures: true, forkRunsAwaiting: false, forkApprovalRefused: null, touchesWorkflows: false },
        review: reviewFacts(row, head, tasks, ownEdges([], tasks)),
        merge: { batch: null, place: null, mergeable: "mergeable", inFlight: null, refused: r, approverCanWrite: true, humanRule: null, ejected: null },
      } satisfies Facts;
    },
  };
  try {
    await reduceItem(db, { item: pr, at: T0, key: "comment:m1", kind: "command", by: { login: "mira", at: T0, via: "github" }, commands: [{ word: "merge", fullReview: false }], text: "merge" }, deps);
    const review = await insertTask(db, { item: pr, kind: "review", scope: "final", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: head }, at(1));
    for (const t of await tasksOf(db, pr)) if (t.id !== review.id) await moveTask(db, t.id, ["queued", "running"], { state: "cancelled", at: at(1) });
    await moveTask(db, review.id, ["queued"], { state: "done", at: at(1), outcome: "replied", result: { summary: "fine" } });
    const queued = await recheckItem(db, pr, at(2), "recheck", { deps });
    assert.equal(queued.next.type, "merge", "green and covered: the PR waits in the merge queue");

    const needs = { item: pr, at: at(3), kind: "merge-event" as const, event: { kind: "needs-resolution" as const, item: pr, head, base } };
    const r = await reduceItem(db, needs, deps);
    assert.ok(r.next.type === "start-task" && r.next.task.kind === "conflict", r.next.why);
    assert.equal(r.next.task.trigger.batchResolve, true);
    assert.equal(r.next.task.trigger.base, base, "the resolution is made onto the car's base");
    assert.equal((await loadItemRow(db, pr))?.mergeQueued, null, "out of the queue while it is resolved");
    // The train tells it again while the conflict task runs: still one conflict task.
    await reduceItem(db, { ...needs, at: at(4) }, deps);
    await recheckItem(db, pr, at(5), "recheck", { deps });
    assert.equal((await tasksOf(db, pr)).filter((t) => t.kind === "conflict").length, 1);

    // The resolution onto that base is made: back to the queue, with no second conflict task.
    const conflict = (await tasksOf(db, pr)).find((t) => t.kind === "conflict")!;
    await moveTask(db, conflict.id, ["queued", "running"], { state: "done", at: at(6), outcome: "pushed", result: { summary: "resolved" } });
    resolution = { commit: "r".repeat(40), base, at: at(6) };
    const back = await recheckItem(db, pr, at(7), "recheck", { deps });
    assert.equal(back.next.type, "merge", back.next.why);
    assert.equal((await tasksOf(db, pr)).filter((t) => t.kind === "conflict").length, 1);
  } finally {
    await db.close();
  }
});

test("a question these kinds report is read as commands; one whose commands do not read is answered in words, and one with no text fails the try", () => {
  const asked = reportEnd({ outcome: "needs-decision", summary: "Two ways", question: { kind: "decision", text: "Keep the new name?", recommendation: ["drop 2"] as never, options: [] } }, "org/app");
  assert.ok(asked.end === "outcome" && asked.outcome === "needs-decision");
  assert.deepEqual(asked.result.question?.recommendation, [{ word: "drop", part: 2 }]);
  const unreadable = reportEnd({ outcome: "needs-decision", summary: "Two ways", question: { kind: "decision", text: "Keep it?", recommendation: [42] as never, options: [] } }, "org/app");
  assert.ok(unreadable.end === "outcome" && unreadable.outcome === "needs-decision");
  assert.deepEqual(unreadable.result.question?.recommendation, []);
  const textless = reportEnd({ outcome: "needs-decision", summary: "Two ways", question: { kind: "decision", recommendation: ["drop 2"] as never, options: [] } as never }, "org/app");
  assert.equal(textless.end === "outcome" && textless.outcome, "failed");
});
