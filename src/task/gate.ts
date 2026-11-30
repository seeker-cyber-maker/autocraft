// The gate (design 3.2): one for every push. Head lease, mechanical checks, dependency rule, lint on a fresh build pod,
// the push check call, then the push through src/github/write.ts. A refusal names every problem.
import type { Db } from "../db/index.ts";
import { AUTO_RULE, startedByPerson } from "../item/contract.ts";
import { GATE_STEPS, type GateInput, type GateProblem, type GateProblemCode, type GateResult, type GateStep, type TaskKind } from "./contract.ts";
import { loadItems, refKey } from "../data/mirror/index.ts";
import { loadItemRow, openQuestion } from "../data/item/index.ts";
import { loadTask } from "../data/task/index.ts";
import { headAccepted } from "../item/facts.ts";
import { infraLayerOf } from "../effects/infra.ts";
import { exec, fixupDir, Git, type Exec } from "../github/git.ts";
import { nameGiveaway, patchGiveaway, QUIET_PATCH_REFUSAL } from "../security/rules.ts";
import { buildScriptsAt, isLicenceOrOwnership, trustPath, type BuildScripts, type TreeReader } from "./protected.ts";
import { dependencyChanges, lintsAllowed, riskChanges } from "./manifest.ts";
import { rustAttrChange, TEST_PATH } from "./test-guard.ts";
import { buildTestOnPod, licencesOnPod, lintOnPod } from "./build-check.ts";
import { repoHasNoCi } from "../merge/no-ci.ts";
import { pushCheck } from "./push-check.ts";
import { InfraError } from "../effects/infra.ts";
import { guardRepo, guardTaskPush, liveOf, TASK_PUSH_ACTION, type Live } from "../github/guard.ts";
import { pushBranch, pushOwnBranch, type Writer } from "../github/write.ts";
import { forkOf } from "../github/fork.ts";
import { isFork } from "../github/pushable.ts";
import { pipelineActor } from "../github/pipeline-account.ts";
import { FORK_WORKFLOWS_REASON, PUSH_DENIED, pushFailure, transientError } from "../github/push-error.ts";
import { Client } from "../mirror.ts";
import { openImplementationPr } from "./kinds/implement.ts";

export type GateDeps = {
  /** AutoCraft's clone of the repository, which holds the base and the session's commit (src/task/workspace.ts commitOf). */
  tree(input: GateInput): Promise<TreeReader>;
  /**
   * rustfmt and clippy on the change, on a fresh build pod, and in a repo with no CI also the build and test of the changed tree
   * (design Q5); the gate waits for the build tasks' end events.
   */
  lint(input: GateInput, db: Db): Promise<GateProblem[]>;
  /** One read-only model call judging the diff against the scope sentence. */
  pushCheck(input: GateInput, db: Db): Promise<GateProblem[]>;
  /**
   * The push with the head lease, recorded in own_pushes. A refusal that says the branch moved or cannot take the push is
   * `ok: false`; GitHub or the network failing for a moment throws InfraError("github").
   */
  /**
   * `denied`: GitHub refuses the push for good (no access to the branch, a workflow file); only a person can change that.
   * `workflows`: the refusal is of a workflow change on the author's fork, which GitHub lets no app push.
   */
  push(input: GateInput, db: Db): Promise<{ ok: true; head: string; pr?: number } | { ok: false; detail: string; denied?: true; workflows?: true }>;
  /**
   * The licence (an SPDX expression) of each named crate as Cargo resolves it on a fresh build pod; null when it has none.
   * `failed`: Cargo could not resolve the change's dependencies.
   */
  licences(input: GateInput, crates: string[], db: Db): Promise<Map<string, string | null> | { failed: string }>;
};

const cloneOf = async (input: GateInput): Promise<Git> => {
  const g = new Git(exec, fixupDir(), input.repo);
  await g.init();
  return g;
};

/**
 * The real seam. Lint, the build and test of a repo with no CI, and the licence lookup are build tasks on a fresh build pod (src/task/build-check.ts), the push check a
 * call on the task's Task Runner (src/task/push-check.ts). An implement task's push opens its own PR (`openImplementationPr`);
 * every other push goes to the PR's branch (`pushPrHead`).
 */
export const gateDeps: GateDeps = {
  tree: cloneOf,
  lint: async (input, db) => {
    const tree = await cloneOf(input);
    const [lint, built] = await Promise.all([lintOnPod(db, input, tree), (await repoHasNoCi(db, input.repo)) ? buildTestOnPod(db, input, tree) : []]);
    return [...lint, ...built];
  },
  pushCheck: async (input, db) => await pushCheck(input, db),
  push: async (input, db) => input.task.kind === "implement" ? await openImplementationPr(db, input) : await pushPrHead(db, input),
  licences: async (input, crates, db) => await licencesOnPod(db, input, crates, await cloneOf(input), licenceAllowed),
};

/** `live`: GitHub's PR as it is now (head, state), which the grant reads right before the push. */
export type PushDeps = { exec: Exec; root: string; live: Live };
const realPushDeps = (db: Db): PushDeps => ({ exec, root: fixupDir(), live: liveOf(db, new Client(100)) });
const oneLine = (s: string, max = 300): string => s.replace(/\s+/g, " ").trim().slice(0, max);

/** AutoCraft's own branch for a PR's conflict resolution, beside the batch branches; each new resolution of the PR replaces it. */
export const resolutionBranch = (number: number): string => `autocraft/resolved-${number}`;

/**
 * Where a resolution went: AutoCraft's own branch and its repository (owner/name), or why not. `denied`: GitHub refuses the push
 * to AutoCraft's own branch for good (a missing permission, a ruleset on autocraft/* branches), so another try fails the same way.
 */
export type ResolutionPush = { ok: true; head: string; remote: string; branch: string } | { ok: false; detail: string; denied?: true };

/**
 * The push of a conflict resolution a merge batch takes (a conflict task whose merge the PR's branch cannot take): under the
 * task's grant (guardTaskPush: the running task at its head, the PR open there), the resolved merge commit goes to AutoCraft's own
 * branch where the batch branches go (the base repository on the app identity, else the pipeline account's fork), never to the
 * PR's branch. It is a repo write for the PR's merge, which needs neither switch when a person started or approved the PR. A
 * GitHub failure that passes is infra on the github layer; a refusal that stays is `denied`.
 */
export async function pushResolution(db: Db, input: GateInput, d: PushDeps = realPushDeps(db)): Promise<ResolutionPush> {
  const { repo, number } = input.task.item;
  const g = await guardTaskPush(db, { repo, number }, input.task.id, input.base, d.live);
  if ("refused" in g) return { ok: false, detail: g.refused };
  const row = await loadItemRow(db, { repo, number });
  const rg = await guardRepo(db, repo, "merge", "pipeline", undefined, { members: [{ ok: !!row && startedByPerson(row) }] });
  if ("refused" in rg) return { ok: false, detail: rg.refused };
  const w: Writer = { db, login: "core" };
  const branch = resolutionBranch(number);
  const refused = (stderr: string): ResolutionPush => {
    const f = pushFailure(stderr, `GitHub refused the push of ${branch}`);
    if (f.kind === "retry" || f.kind === "superseded") throw new InfraError("github", oneLine(`the push of ${branch} failed: ${f.reason}`));
    return { ok: false, denied: true, detail: oneLine(f.kind === "failed" ? `the push of ${branch} failed: ${stderr}` : f.reason) };
  };
  let remote: string;
  try {
    remote = await forkOf(w, rg, d.exec, (await pipelineActor(db, repo, d.exec)).login, repo, { task: input.task.id });
  } catch (e) {
    const msg = String((e as Error).message ?? e);
    // A fork GitHub has not shown yet, or a failure that passes, is tried again; a refusal that stays is the try's.
    if (/not visible yet/.test(msg) || transientError(e)) throw new InfraError("github", oneLine(msg), { cause: e });
    return refused(msg);
  }
  const git = new Git(d.exec, d.root, repo);
  await git.init();
  const r = await pushOwnBranch(w, rg, git, "resolution-push", { repo, number, remote, branch, sha: input.commit }, { task: input.task.id, head: input.base });
  return r.code === 0 ? { ok: true, head: input.commit, remote, branch } : refused(r.stderr);
}

/**
 * The push of a task's commit to its PR's branch (design 3.2 step 6), under the item core's grant (guardTaskPush, which reads the
 * PR on GitHub at the task's starting head) and with git's lease on that head, through write.ts, which records it in own_pushes.
 * The commit is in AutoCraft's clone, where the harness made it. A branch that moved, or a push GitHub refuses
 * for good (no access to the fork, a workflow file, a protected branch), pushes nothing and says why; a failure that passes is
 * infra on the github layer.
 */
export async function pushPrHead(db: Db, input: GateInput, d: PushDeps = realPushDeps(db)): Promise<{ ok: true; head: string } | { ok: false; detail: string; denied?: true; workflows?: true }> {
  const { repo, number } = input.task.item;
  const action = TASK_PUSH_ACTION[input.task.kind];
  if (!action) return { ok: false, detail: `a ${input.task.kind} task pushes no pull request branch` };
  const g = await guardTaskPush(db, { repo, number }, input.task.id, input.base, d.live);
  if ("refused" in g) return { ok: false, detail: g.refused };
  const row = (await loadItems(db, [{ repo, number }], "pr")).get(refKey(repo, number));
  if (!row || row.kind !== "pr" || !row.head_repo || !row.head_ref) return { ok: false, detail: `${repo}#${number} has no head branch AutoCraft knows` };
  const git = new Git(d.exec, d.root, repo);
  await git.init();
  const w: Writer = { db, login: "core" };
  const changed = input.diff.reduce((n, f) => n + f.patch.split("\n").filter((l) => /^[+-](?![+-]{2} )/.test(l)).length, 0);
  const r = await pushBranch(w, git, action, g, { remote: row.head_repo, branch: row.head_ref, sha: input.commit },
    { task: input.task.id, from: input.base, to: input.commit, files: input.diff.map((f) => f.path), changed });
  if (r.code === 0) return { ok: true, head: input.commit };
  const f = pushFailure(r.stderr, PUSH_DENIED);
  if (f.kind === "retry" && f.infra) throw new InfraError("github", oneLine(f.reason));
  if (f.kind === "denied" || f.kind === "workflows") {
    const fork = isFork(row);
    // No permission of the app's lets it push workflow changes to a fork.
    if (f.kind === "workflows") return fork ? { ok: false, denied: true, workflows: true, detail: FORK_WORKFLOWS_REASON } : { ok: false, denied: true, detail: oneLine(f.reason) };
    const noEdits = fork && !row.maintainer_can_modify;
    return { ok: false, denied: true, detail: oneLine(`${f.reason}${noEdits ? ": the branch is on the author's fork, which does not allow edits by maintainers" : ""}`) };
  }
  return { ok: false, detail: oneLine(f.reason) };
}

/**
 * Runs the steps in order. The harness steps (lease, mechanical, dependencies) all run, so a refusal there names every problem
 * they find, at the first step that refused. Lint, the push check and the push run only on a change the harness passed, each
 * after the one before it passed; the lease is read again right before the push. A failure a layer raises (InfraError) ends
 * the pass with that layer and no problems.
 */
export async function gate(db: Db, input: GateInput, deps: GateDeps): Promise<GateResult> {
  let step: GateStep = "lease";
  try {
    const found: GateProblem[] = [];
    let refused: GateStep | null = null;
    const note = (s: GateStep, problems: GateProblem[]) => {
      if (problems.length && refused === null) refused = s;
      found.push(...problems);
    };
    note("lease", await lease(db, input));
    step = "mechanical";
    const ctx = await changeContext(await deps.tree(input), input);
    note("mechanical", mechanical(input, ctx));
    step = "dependencies";
    note("dependencies", await dependencies(input, deps, ctx, db));
    if (refused !== null) return { pass: false, step: refused, problems: found };
    for (const [s, run] of [["lint", deps.lint], ["push-check", deps.pushCheck]] as const) {
      step = s;
      const problems = await run(input, db);
      if (problems.length) return { pass: false, step: s, problems };
    }
    // Lint and the push check take minutes: a person may have held, reopened or asked meanwhile.
    step = "lease";
    const late = await lease(db, input);
    if (late.length) return { pass: false, step, problems: late };
    step = "push";
    const pushed = await deps.push(input, db);
    if (!pushed.ok) return { pass: false, step, problems: [pushProblem(pushed)] };
    return { pass: true, head: pushed.head, ...(pushed.pr !== undefined && { pr: pushed.pr }), steps: GATE_STEPS.map((s) => ({ step: s, ok: true as const })) };
  } catch (e) {
    const layer = infraLayerOf(e);
    if (layer === null) throw e;
    return { pass: false, step, problems: [], infra: { layer, error: String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 300) } };
  }
}

/**
 * The gate of a clean merge of the default branch that the harness made (kind `update`, design 3.3): the full lease (the head and
 * the item's I4 and I8 conditions), then the push with the lease. Steps 2–5 do not run: the merge adds no change of its own, and
 * its diff is the default branch's changes, which those checks would refuse for the wrong reason. A merge a session resolved (kind `conflict`) goes through `gate` with the diff
 * of its resolution against the merge commit.
 */
export async function mergeGate(db: Db, input: GateInput, deps: Pick<GateDeps, "push">): Promise<GateResult> {
  let step: GateStep = "lease";
  try {
    const refused = await lease(db, input);
    if (refused.length) return { pass: false, step, problems: refused };
    step = "push";
    const pushed = await deps.push(input, db);
    if (!pushed.ok) return { pass: false, step, problems: [pushProblem(pushed)] };
    return { pass: true, head: pushed.head, steps: [{ step: "lease", ok: true }, { step: "push", ok: true }] };
  } catch (e) {
    const layer = infraLayerOf(e);
    if (layer === null) throw e;
    return { pass: false, step, problems: [], infra: { layer, error: String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 300) } };
  }
}

/** A push the seam refused, as the gate's problem: denied for good (a workflow change on a fork apart), or refused. */
const pushProblem = (p: { detail: string; denied?: true; workflows?: true }): GateProblem =>
  problem("push", p.workflows ? "push-workflows" : p.denied ? "push-denied" : "push-refused", p.detail);

const problem = (step: GateStep, code: GateProblemCode, detail: string, at: { path?: string; line?: number } = {}): GateProblem =>
  ({ step, code, ...(at.path !== undefined && { path: at.path }), ...(at.line !== undefined && { line: at.line }), detail });
const short = (sha: string | null | undefined): string => (sha ? sha.slice(0, 8) : "none");

/** Step 1: the head lease and the item's own conditions for a push (I4, I8). */
export async function lease(db: Db, input: GateInput): Promise<GateProblem[]> {
  return [...await headLease(db, input), ...await itemLease(db, input)];
}

/** The head: the item's head is still the one the task started from. An issue has no head: its task opens a PR of its own. */
export async function headLease(db: Db, input: GateInput): Promise<GateProblem[]> {
  const { repo, number } = input.task.item;
  const row = (await loadItems(db, [{ repo, number }], "pr")).get(refKey(repo, number));
  if (row?.kind === "issue") return [];
  const moved = (detail: string) => [problem("lease", "head-moved", detail)];
  if (!row) return moved(`${repo}#${number} is not a pull request AutoCraft knows`);
  if (row.state !== "OPEN") return moved(`${repo}#${number} is ${row.state.toLowerCase()}`);
  if (row.head_oid !== input.base) return moved(`the head moved from ${short(input.base)} to ${short(row.head_oid)} since the task started`);
  return [];
}

/** The item conditions a push needs. */
type ItemLeaseCode = Extract<GateProblemCode, "task-ended" | "item-parked" | "item-closed" | "question-open" | "no-goal" | "head-not-accepted">;

/**
 * The item: the task is still running (a hold, a reopen or a replacing command cancels it), the item is neither parked nor
 * closed, no question is open (I4), and the push is one I8 allows. A task a person asked for (`requestedBy`, whose write access
 * request() checked) carries its own authority at the head they asked at, which the head lease holds. Any other task needs a
 * goal that a person or the automatic rule set, and a starting head that is the accepted head or reached from it by
 * AutoCraft's own pushes.
 */
export async function itemLease(db: Db, input: GateInput): Promise<GateProblem[]> {
  const { task } = input;
  const ref = `${task.item.repo}#${task.item.number}`;
  const out: GateProblem[] = [];
  const add = (code: ItemLeaseCode, detail: string) => out.push(problem("lease", code, detail));
  const now = await loadTask(db, task.id);
  if (now?.state !== "running") add("task-ended", now ? `task ${task.id} is ${now.state}` : `task ${task.id} is gone`);
  const row = await loadItemRow(db, task.item);
  if (!row) {
    add("no-goal", `${ref} has no item row`);
    return out;
  }
  if (row.state === "merged" || row.state === "closed") add("item-closed", `${ref} is ${row.state}`);
  if (row.state === "parked" || row.parked)
    add("item-parked", `${ref} is ${row.parked?.kind === "backlog" ? "in the backlog" : "on hold"}${row.parked ? ` (${row.parked.by})` : ""}`);
  const question = await openQuestion(db, task.item);
  if (question || row.state === "asking") add("question-open", question ? `question ${question.id} is open on ${ref}` : `${ref} is asking a question`);
  const person = task.requestedBy !== null && task.requestedBy.login !== AUTO_RULE;
  if (person) return out;
  if (row.goal === null || (row.approved ?? row.started) === null) add("no-goal", `nobody set a goal on ${ref}`);
  if (row.kind === "pr" && !(await headAccepted(db, row, input.base)))
    add("head-not-accepted", `the head ${short(input.base)} is not the accepted head ${short(row.acceptedHead)} or reached from it by AutoCraft's own pushes`);
  return out;
}

/** What the mechanical and dependency steps read from AutoCraft's clone. */
export type ChangeContext = {
  /** The build scripts Cargo runs at the base, at each of the input's other parents, and at the commit; null when that side could not be read. */
  scripts: { base: BuildScripts; parents: BuildScripts[]; commit: BuildScripts };
  /**
   * Each changed Cargo.toml at the base and at the commit (null: no such file); "unreadable" when the clone could not give it.
   * `parents`: the file at each of the input's other parents, null when that parent has none, "unreadable" when the clone could not give it.
   */
  manifests: Map<string, Manifest | "unreadable">;
};

type Manifest = { before: string | null; after: string | null; parents: (string | null | "unreadable")[] };

/**
 * What a manifest check finds between the base and the commit, less what it does not also find between each other parent and
 * the commit: a merge is judged only on what it adds beyond every parent. A parent whose file could not be read or does not
 * parse excuses nothing.
 */
function onEverySide<T>(m: Manifest, find: (before: string | null) => T[] | null, key: (x: T) => string = String): T[] | null {
  const own = find(m.before);
  if (own === null) return null;
  const others = m.parents.map((p) => (p === "unreadable" ? null : find(p)?.map(key) ?? null));
  return own.filter((x) => others.every((o) => o === null || o.includes(key(x))));
}

const MANIFEST = /(^|\/)Cargo\.toml$/;

/** The build scripts at `sha` that exist there: Cargo's default `build.rs` beside a manifest counts only when the file is there. */
async function scriptsAt(tree: TreeReader, sha: string): Promise<BuildScripts> {
  const scripts = await buildScriptsAt(tree, sha);
  const ls = await tree.git(["ls-tree", "-r", "--name-only", sha]);
  if (scripts === null || ls.code !== 0) return null;
  const files = new Set(ls.stdout.split("\n").filter(Boolean));
  return new Set([...scripts].filter((p) => files.has(p)));
}

export async function changeContext(tree: TreeReader, input: GateInput): Promise<ChangeContext> {
  const parents = input.parents ?? [];
  const scripts = {
    base: await scriptsAt(tree, input.base), parents: await Promise.all(parents.map((p) => scriptsAt(tree, p))), commit: await scriptsAt(tree, input.commit),
  };
  const manifests: ChangeContext["manifests"] = new Map();
  const read = async (sha: string, path: string): Promise<string | undefined> => {
    const r = await tree.file(sha, path);
    return r.ok ? r.content : undefined;
  };
  for (const f of input.diff) {
    if (!MANIFEST.test(f.path) && !(f.from && MANIFEST.test(f.from))) continue;
    const before = f.status === "added" || (f.from !== undefined && !MANIFEST.test(f.from)) ? null : await read(input.base, f.from ?? f.path);
    const after = f.status === "deleted" || !MANIFEST.test(f.path) ? null : await read(input.commit, f.path);
    const at = MANIFEST.test(f.path) ? f.path : f.from!;
    const others = await Promise.all(parents.map(async (p): Promise<Manifest["parents"][number]> => {
      const content = await read(p, at);
      if (content !== undefined) return content;
      return (await tree.git(["cat-file", "-e", `${p}:${at}`])).code === 0 ? "unreadable" : null;
    }));
    manifests.set(f.path, before === undefined || after === undefined ? "unreadable" : { before, after, parents: others });
  }
  return { scripts, manifests };
}

/** An instruction's sentences: `.`, `;`, `!` or `?` ends one only before a space or the end, so paths and lint names stay whole. */
const sentences = (t: string): string[] => t.split(/[.;!?](?=\s|$)|\n/);
/** A negation just before a verb: "do not allow", "never ignore", "don't remove the". */
const NEGATED = /\b(not|never|don'?t|no|without)\s+(?:\w+\s+){0,2}$/i;
const ALLOW_VERB = /\b(allow|expect|silence|suppress)\b/gi;
const IGNORE_VERB = /\bignored?\b/gi;
const DELETE_VERB = /\b(delete|remove|drop|rename)\b/gi;
const CFG_WORD = /\bcfg\b/gi;
const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether one sentence of the instruction has the verb, not negated, and names `name` exactly (not as part of a longer name or path). */
function said(instruction: string, verb: RegExp, name: string): boolean {
  if (!name) return false;
  const named = new RegExp(`(^|[^\\w:/.-])${escape(name)}($|[^\\w:/-])`);
  return sentences(instruction).some((s) => named.test(s) && [...s.matchAll(verb)].some((m) => !NEGATED.test(s.slice(0, m.index))));
}

/** The names an instruction may use for a lint: its path, and for a tool's lint with a specific name (`clippy::too_many_lines`) that name alone. */
const lintNames = (lint: string): string[] => {
  const last = lint.split("::").pop()!;
  return last !== lint && last.includes("_") ? [lint, last] : [lint];
};

/**
 * What a task's instruction asks for in so many words: the one way past the attribute and test checks, per named target. A
 * silenced lint needs its name beside allow, expect, silence or suppress; an ignored test its name beside ignore; a deleted
 * test its name, a test file its path or file name, a test module `mod <name>`, beside delete, remove, drop or rename; a
 * changed test configuration the test or `mod <name>` it guards beside `cfg`. Each in one sentence, the verb not negated.
 */
function asked(instruction: string | null) {
  const t = instruction ?? "";
  return {
    allow: (lints: string[]): boolean => lints.length > 0 && lints.every((l) => lintNames(l).some((n) => said(t, ALLOW_VERB, n))),
    ignore: (test: string | null): boolean => test !== null && said(t, IGNORE_VERB, test),
    deletes: (...names: string[]): boolean => names.some((n) => said(t, DELETE_VERB, n)),
    cfg: (target: string | null): boolean => target !== null && said(t, CFG_WORD, target),
  };
}

/** A file the change leaves with a mode other than it had: any mode git reports, except a new plain file's. */
const modeChanged = (f: GateInput["diff"][number]): boolean => f.status !== "deleted" && f.mode !== undefined && !(f.status === "added" && f.mode === "100644");
const fileName = (p: string): string => p.split("/").pop() ?? p;

/**
 * Step 2: protected paths (the trust paths, licence and ownership files, the build scripts at the base, at a merge's other
 * parents and at the commit), build-time and source settings of a manifest, symlinks, binaries, modes, silenced lints, deleted,
 * ignored or configured-out tests, giveaway wording. A merge's build scripts and manifest settings count only where the commit
 * differs from every parent. Pure over what the clone gave.
 */
export function mechanical(input: GateInput, ctx: ChangeContext): GateProblem[] {
  const out: GateProblem[] = [];
  const add = (code: GateProblemCode, detail: string, at: { path?: string; line?: number } = {}) => out.push(problem("mechanical", code, detail, at));
  const asks = asked(input.task.instruction);
  const { base: scriptsBase, parents: scriptsParents, commit: scriptsCommit } = ctx.scripts;
  const before = new Map<string, number>(), after = new Map<string, number>(), modsBefore = new Map<string, number>(), modsAfter = new Map<string, number>();
  const count = (m: Map<string, number>, names: string[]) => { for (const n of names) m.set(n, (m.get(n) ?? 0) + 1); };
  const parents = input.parents ?? [];
  const sides: [string, BuildScripts][] = [[input.base, scriptsBase], ...parents.map((p, i): [string, BuildScripts] => [p, scriptsParents[i] ?? null]), [input.commit, scriptsCommit]];
  for (const [sha, s] of sides)
    if (s === null) add("protected-path", `the build scripts at ${short(sha)} could not be read to check the change`);
  const touched = new Set(input.diff.flatMap((f) => [f.from, f.path].filter((x): x is string => !!x)));
  // A path counts only when its status at the commit differs from its status at the base and at every other parent.
  const from = sides.slice(0, -1).map(([, s]) => s);
  if (scriptsCommit && from.every((s) => s !== null))
    for (const p of new Set(sides.flatMap(([, s]) => [...(s ?? [])])))
      if (from.every((s) => s!.has(p) !== scriptsCommit.has(p)) && !touched.has(p)) add("protected-path", `${p} ${scriptsCommit.has(p) ? "becomes" : "stops being"} a build script`, { path: p });
  for (const f of input.diff) {
    for (const p of new Set([f.from, f.path].filter((x): x is string => !!x)))
      if (sides.some(([, s]) => trustPath(p, s)) || isLicenceOrOwnership(p)) add("protected-path", `${p} is a protected file`, { path: p });
    if (f.symlink) add("symlink", `${f.path} is a symbolic link`, { path: f.path });
    if (f.binary) add("binary", `${f.path} is a binary file`, { path: f.path });
    if (modeChanged(f)) add("mode-change", `${f.path} gets file mode ${f.mode}`, { path: f.path });
    if (input.quiet && (patchGiveaway(f.patch) || (f.status !== "modified" && nameGiveaway(f.path)))) add("giveaway-wording", QUIET_PATCH_REFUSAL, { path: f.path });
    const gone = f.status === "deleted" ? f.path : f.status === "renamed" && f.from && !TEST_PATH.test(f.path) ? f.from : null;
    if (gone !== null && TEST_PATH.test(gone)) {
      if (!asks.deletes(gone, fileName(gone))) add("test-deleted", `the test file ${gone} is deleted`, { path: gone });
      continue;
    }
    const m = ctx.manifests.get(f.path);
    if (m === "unreadable") add("protected-path", `${f.path} could not be read to check it`, { path: f.path });
    else if (m) {
      const dir = f.path.slice(0, -"Cargo.toml".length).replace(/\/$/, "");
      const risks = onEverySide(m, (b) => riskChanges(b, m.after, dir));
      if (risks === null) add("protected-path", `${f.path} does not parse as a Cargo manifest`, { path: f.path });
      else for (const r of risks) add("protected-path", `${f.path} ${r.slice(0, 200)}: a build-time or source setting`, { path: f.path });
      for (const lint of onEverySide(m, (b) => lintsAllowed(b, m.after)) ?? [])
        if (!asks.allow([lint])) add("allow-attribute", `${f.path} sets lint ${lint} to allow`, { path: f.path, ...lineAt(f.patch, lint.split("::").pop()!) });
    }
    if (!f.path.endsWith(".rs") && !f.from?.endsWith(".rs")) continue;
    const r = rustAttrChange(f.patch, { testFile: TEST_PATH.test(f.path) });
    count(before, r.testsBefore);
    count(after, r.testsAfter);
    count(modsBefore, r.testModsBefore);
    count(modsAfter, r.testModsAfter);
    for (const s of r.silencing) if (!asks.allow(s.lints)) add("allow-attribute", `${f.path}:${s.line} adds \`${s.text}\`, which switches a lint off`, { path: f.path, line: s.line });
    for (const g of r.ignored) if (!asks.ignore(g.test)) add("test-ignored", `${f.path}:${g.line} marks ${g.test ? `test \`${g.test}\`` : "a test"} as ignored`, { path: f.path, line: g.line });
    for (const c of r.testCfg)
      if (!asks.cfg(c.target)) add("test-deleted", `${f.path}:${c.line} changes \`${c.text}\`${c.target ? ` on ${c.target}` : ""}, which decides whether tests are compiled`, { path: f.path, line: c.line });
  }
  for (const [name, n] of before)
    if (n > (after.get(name) ?? 0) && !asks.deletes(name)) add("test-deleted", `test \`${name}\` is removed, renamed or no longer marked as a test`);
  for (const [name, n] of modsBefore)
    if (n > (modsAfter.get(name) ?? 0) && !asks.deletes(`mod ${name}`)) add("test-deleted", `test module \`${name}\` is removed, renamed or no longer under cfg(test)`);
  return out;
}

/** The file line of the first changed line of a manifest patch that sets `key` (as a key, a dotted key's part or a table name), added lines first. */
function lineAt(patch: string, key: string): { line?: number } {
  const k = escape(key);
  const sets = new RegExp(`^\\s*(\\[\\[?[^\\]]*\\b${k}\\b[^\\]]*\\]|["']?${k}["']?\\s*[.=])`);
  const lines = changedLines(patch);
  const hit = lines.find((l) => l.added && sets.test(l.text)) ?? lines.find((l) => sets.test(l.text));
  return hit ? { line: hit.line } : {};
}

type ChangedLine = { text: string; line: number; added: boolean };

/** The added and removed lines of one file's patch, with their file line (new side for added, old side for removed). */
function changedLines(patch: string): ChangedLine[] {
  const out: ChangedLine[] = [];
  let old = 0, now = 0, inHunk = false;
  for (const l of patch.split("\n")) {
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (h) { inHunk = true; old = Number(h[1]); now = Number(h[2]); continue; }
    if (!inHunk || l.startsWith("\\")) continue;
    if (l.startsWith("diff --git ")) { inHunk = false; continue; }
    if (l.startsWith("+")) out.push({ text: l.slice(1), line: now++, added: true });
    else if (l.startsWith("-")) out.push({ text: l.slice(1), line: old++, added: false });
    else { old++; now++; }
  }
  return out;
}

/** Task kinds that may change dependencies (design 3.2 step 3, open question 2); the others may change only Cargo.lock. */
const DEPENDENCY_KINDS: readonly TaskKind[] = ["do", "implement"];

/**
 * Step 3: a changed dependency only for do and implement, and only with an allowed licence. Read from both sides of each
 * manifest, and for a merge only the changes against every parent; one the mechanical step could not read or parse is refused
 * there. The licence lookup runs whenever the kind may change dependencies, so one refusal names a disallowed licence beside
 * the problems of the other steps.
 */
export async function dependencies(input: GateInput, deps: Pick<GateDeps, "licences">, ctx: ChangeContext, db: Db): Promise<GateProblem[]> {
  const changes = input.diff.flatMap((f) => {
    const m = ctx.manifests.get(f.path);
    if (!m || m === "unreadable") return [];
    const changed = onEverySide(m, (b) => dependencyChanges(b, m.after), (d) => `${d.name}\0${d.crate}\0${d.kept}`);
    return (changed ?? []).map((d) => ({ ...d, path: f.path, ...lineAt(f.patch, d.name) }));
  });
  if (!changes.length) return [];
  const kind = input.task.kind;
  if (!DEPENDENCY_KINDS.includes(kind))
    return changes.map((c) => problem("dependencies", "dependency-kind", `${c.path}${c.line ? `:${c.line}` : ""} changes dependency ${c.crate}; a ${kind} task may change only Cargo.lock`, { path: c.path, ...(c.line !== undefined && { line: c.line }) }));
  const kept = [...new Set(changes.filter((c) => c.kept).map((c) => c.crate))];
  if (!kept.length) return [];
  const licences = await deps.licences(input, kept, db);
  if (!(licences instanceof Map)) return [problem("dependencies", "dependency-licence", licences.failed)];
  return kept.flatMap((crate) => {
    const l = licences.get(crate) ?? null;
    if (l === null) return [problem("dependencies", "dependency-licence", `${crate} names no licence`)];
    return licenceAllowed(l) ? [] : [problem("dependencies", "dependency-licence", `${crate} is licensed ${l}, which is not on the allowed list`)];
  });
}

/** The licences a new dependency may carry (SPDX identifiers): permissive licences only. */
export const ALLOWED_LICENCES: ReadonlySet<string> = new Set([
  "MIT", "MIT-0", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "Zlib", "0BSD", "Unicode-3.0", "Unicode-DFS-2016", "CC0-1.0", "Unlicense", "BSL-1.0",
]);

/** Whether an SPDX expression lets us use the crate under allowed licences: one side of each OR, every side of each AND. `A/B` is the old spelling of `A OR B`. */
export function licenceAllowed(expr: string): boolean {
  const toks = expr.replace(/\//g, " OR ").match(/[()]|[^\s()]+/g) ?? [];
  let i = 0, bad = false;
  const op = (t: string | undefined) => t?.toUpperCase();
  const atom = (): boolean => {
    const t = toks[i++];
    if (t === "(") {
      const v = or();
      if (toks[i++] !== ")") bad = true;
      return v;
    }
    if (t === undefined || t === ")" || ["AND", "OR", "WITH"].includes(op(t)!)) { bad = true; return false; }
    // An exception only adds permissions: the licence it modifies decides.
    if (op(toks[i]) === "WITH") i += 2;
    return ALLOWED_LICENCES.has(t.replace(/\+$/, ""));
  };
  const and = (): boolean => { let v = atom(); while (op(toks[i]) === "AND") { i++; v = atom() && v; } return v; };
  const or = (): boolean => { let v = and(); while (op(toks[i]) === "OR") { i++; v = and() || v; } return v; };
  const v = or();
  return v && !bad && i === toks.length;
}
