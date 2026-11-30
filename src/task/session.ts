// The item session (design 3.1): one model session per item, in a workspace pod at the item's head, resumed across its
// pushing tasks; the read-only form for reviews and replies, in a workspace of its own that ends with its task. A try runs
// turns until the session reports an outcome; a pushing try reads the change from the pod, passes it through the gate and
// sends a refusal back as a follow-up turn, at most twice. A try a restart cut off goes on where it was: it takes the reply of the
// model call it had queued, in the same session and tree (cutOff).
import type { Db } from "../db/index.ts";
import { BUILD_CHECK_NAME, type ItemKey, type Part, type Question } from "../item/contract.ts";
import { loadItemRow, loadItemRows, openQuestion } from "../data/item/index.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadComments, loadItems, loadRepos, refKey } from "../data/mirror/index.ts";
import { loginsWithRole } from "../data/access/index.ts";
import { ownLoginTest } from "../github/identity.ts";
import { referenceDir } from "../reference.ts";
import { repoDocsFor } from "../sandbox/repo-docs.ts";
import { DISCUSSION_QUERY, fitDiscussion, liveEntries, mirrorEntries, type LivePr, type Writers } from "./review/discussion.ts";
import {
  addGateRecord, bindTaskSession, earlierTasks, earlierTries, endSessionRow, insertSession, liveSession, liveSessions, liveTasksMany, loadTask, loginCutsOf, markStop, noteRun, sessionsOf, taskStops, updateSession,
} from "../data/task/index.ts";
import { adoptCall, ASK_PROMPT, loadCalls } from "../data/runners/index.ts";
import { loadQuiet } from "../data/security/index.ts";
import { awaitCall, withdrawCall, type Outcome as CallOutcome } from "../remote/calls.ts";
import { queueWorkspaceCall } from "../build/workspace-call.ts";
import { finishCallRun } from "../agents/runs.ts";
import { GivenBackError, NoTakerError, StoppedError, WaitLimitError } from "../agents/call.ts";
import { giveBackCheck } from "../runner/core-route.ts";
import { readFailure } from "./ci-logs.ts";
import { buildTestLog } from "./build-check.ts";
import { wholeReplyJson } from "../core/reply-json.ts";
import { InfraError, infraLayerOf } from "../effects/infra.ts";
import { ITEM_SERVER } from "../itemtools/index.ts";
import { relatedStatements } from "../memory/retrieve.ts";
import { tierOfModel } from "../remote/mode.ts";
import type { Tier } from "../remote/protocol.ts";
import { cachedDiff, gh, ghDiff, type DiffResult } from "./review/diff.ts";
import { exec, fixupDir, Git } from "../github/git.ts";
import { readConfig, SETTINGS } from "../data/control/index.ts";
import {
  GATE_REFUSALS_MAX, HARNESS_KINDS, LOGIN_CUTS_MAX, OUTCOMES, deniedPush, SESSION_LIMIT_DEFAULTS, STOPS_CONTINUED_MAX,
  type CannotBlock, type GateInput, type GateProblem, type GateRecord, type GateResult, type ItemSession, type ItemStanding, type KindModule, type RunEnd, type SessionForm, type SessionInput, type StoppedEnd, type TurnCut, type TurnStopLimit,
  type SessionReport, type Task, type TaskRun, type TaskState, type TextProblem,
} from "./contract.ts";
import { gate, gateDeps, mergeGate } from "./gate.ts";
import { ensurePrompts } from "../data/prompts/index.ts";
import { callVersionOf, claudeParts, claudePromptOf, repoGuidance } from "../prompts/index.ts";
import { taskPromptId, upstreamNote } from "./kinds/prompt-text.ts";
import { ownerOf, slugOf } from "../owners.ts";
import { endItemSessions, withdrawIfStopped } from "./stop.ts";
import { REFERENCE_SERVER } from "../remote/bundle.ts";
import { ciLogPath, PR_DIFF_PATH, REPO_DOC_NAMES, REPO_DOCS_DIR, workspaceDeps, type DependencyFetch, type InputFile, type Seed, type WorkspaceDeps, type WorkspaceRef } from "./workspace.ts";
import type { UpstreamClones } from "./upstreams.ts";

/** Turns one try sends at most, whatever they are (the task, report requests, gate follow-ups); past it the try fails. */
export const TRY_TURNS_MAX = 8;
/** A pushing session with more turns than this, or older than a day, is ended at its next task and a fresh one starts. */
export const SESSION_TURNS_MAX = 40;
export const SESSION_AGE_MS = 24 * 3600_000;
/** A failing check's log placed in the pod is cut to its last this many characters per failed step. */
export const CI_LOG_CAP = 400_000;
const SHA = /^[0-9a-f]{40}$/;

/**
 * One model turn asked of the runner seam. `resume`: the call whose harness session the turn continues. `adopt`: the turn is the
 * reply of that call, which the run queued before a restart and is still open or answered: it is waited for, not asked again.
 * `queued`: told the id of the call as soon as it is queued, so a restart finds it on the run.
 */
export type TurnRequest = {
  db: Db; session: ItemSession; task: Task; run: TaskRun; workspace: WorkspaceRef;
  prompt: string; resume: string | null; readOnly: boolean; adopt?: string; queued?: (callId: string) => Promise<void>;
  /** The call gets the repo's reference documentation tools. */
  reference?: boolean;
};
/** Where a run's last call is: `open` (queued, leased, or answered and unread), `read` (its reply was read), or `ended` (failed or gone). */
export type EarlierCall = "open" | "read" | "ended";
/**
 * A turn's reply: the report, or null with why the reply was not one; `model`: the model the turn ran on. `stopped`: the helper
 * ended the turn before its reply, at a progress limit or a cut (TurnStopLimit), with the model's last text; the report is then null.
 * `cost`: what the turn's call reported, in USD; null when it reported none (a stopped turn: its tokens stay on its agent run).
 */
export type TurnReply = { callId: string; report: SessionReport | null; error?: string; cost: number | null; model?: string; stopped?: { limit: TurnStopLimit; error: string; lastText: string | null } };

/** The item's own facts a session's inputs come from; each has a real default, and the simulator and tests replace them. */
export type InputDeps = {
  /** The title, body and discussion (src/task/review/discussion.ts): a pull request's read live with its review threads, an issue's from the mirror. */
  item(db: Db, item: ItemKey): Promise<SessionInput["item"]>;
  /** The item's start and merge approval, from its row. */
  standing(db: Db, item: ItemKey): Promise<ItemStanding | null>;
  /** The default branch's maintainer documents (AGENTS.md as AGENTS.txt, ROADMAP.md) that exist; none when they cannot be read. */
  repoDocs(db: Db, repo: string): Promise<{ name: string; text: string }[]>;
  /** Whether the repo has private reference documentation, whose tools a review's calls get. */
  reference(repo: string): boolean;
  parts(db: Db, item: ItemKey): Promise<Part[]>;
  question(db: Db, item: ItemKey): Promise<Question | null>;
  /** Whether the item is a pull request, as the mirror has it: only a PR has a diff to place. */
  isPr(db: Db, item: ItemKey): Promise<boolean>;
  /** The PR's diff at the task's head (the cached read), null when the task names no head. The session gets its text; a review's size check reads it before the seed. */
  prDiff(db: Db, task: Task): Promise<DiffResult | null>;
  /**
   * The failing checks' logs at the task's head, one text per check. `notYet`: the check failed in an Actions run whose failed
   * steps' log GitHub has not served yet, and a later read may find it (not gone, not a timeout or cancel).
   */
  ciLogs(db: Db, task: Task): Promise<{ check: string; text: string; notYet?: true }[]>;
  ownerStatements(db: Db, item: ItemKey): Promise<string[]>;
  /** The default branch head, for a seed at `default-head` that names no commit. */
  defaultHead(db: Db, repo: string): Promise<string>;
  /** Whether the item is a quiet security PR, whose pushes the gate checks for giveaway wording. */
  quiet(db: Db, item: ItemKey): Promise<boolean>;
};

/** What a session needs from outside: the runner call, the workspace pods, the gate and the item's inputs, so tests can stub them. */
export type SessionDeps = {
  /** One model turn on the claimed Task Runner; returns the session's report, or throws an InfraError. */
  turn(o: TurnRequest): Promise<TurnReply>;
  /** The workspace pods; the real ones (`workspaceDeps`) when absent. */
  workspace?: WorkspaceDeps;
  /** The gate; `gate(db, input, gateDeps)` when absent. */
  gate?: (db: Db, input: GateInput) => Promise<GateResult>;
  /** The gate of a clean harness merge (kind update): lease and push; `mergeGate(db, input, gateDeps)` when absent. */
  mergeGate?: (db: Db, input: GateInput) => Promise<GateResult>;
  /** Keeps a gate pass on the run; `addGateRecord` when absent. */
  recordGate?: (db: Db, runId: number, record: GateRecord) => Promise<void>;
  /** Where a run's last call is, for a try a restart cut off; read from `remote_calls` when absent. */
  earlierCall?: (db: Db, callId: string) => Promise<EarlierCall>;
  /** The task's current state, null when its row is gone; read from `tasks` when absent. */
  taskState?: (db: Db, taskId: number) => Promise<TaskState | null>;
  inputs?: Partial<InputDeps>;
  now?: () => string;
};

// ---- sessions ---------------------------------------------------------------------------------------------------------

const ageMs = (s: ItemSession, at: string): number => Date.parse(at) - Date.parse(s.startedAt);

/**
 * The item's session for a task of `form`. Pushing: the live one, unless `fresh` (a later try starts a fresh session, design
 * 3.5) or it is past SESSION_TURNS_MAX or SESSION_AGE_MS, which are ended first. Read-only: always a new one, so a review never
 * shares a tree or a harness session with another task.
 */
export async function sessionFor(db: Db, item: ItemKey, form: SessionForm, at: string, o: { fresh?: boolean; workspace?: WorkspaceDeps } = {}): Promise<ItemSession> {
  if (form === "push") {
    const live = await liveSession(db, item, "push");
    if (live && !o.fresh && live.turns <= SESSION_TURNS_MAX && ageMs(live, at) <= SESSION_AGE_MS) return live;
    if (live) await endSession(db, live, at, o.workspace);
  }
  return await insertSession(db, { item, form, workspaceId: null, head: null, lastCallId: null, startedAt: at });
}

/** Ends a session and releases its workspace. */
export async function endSession(db: Db, session: ItemSession, at: string, workspace: WorkspaceDeps = workspaceDeps): Promise<void> {
  if (!await endSessionRow(db, session.id, at)) return;
  if (session.workspaceId !== null) await workspace.releaseWorkspace(db, { id: session.workspaceId, repo: session.item.repo, head: session.head ?? "" });
}

/** Item states whose sessions end (endItemSessions). */
const STOPPED_STATES: readonly string[] = ["parked", "merged", "closed"];

/**
 * The session sweep, beside the item sweep: ends the live sessions that nothing will use again, with their workspaces, so the
 * live set stays as large as the work. Of an item that stopped (parked, merged, closed) or has no row; a read-only session no
 * live task runs in (its job ended before its run's own end); a pushing session past SESSION_TURNS_MAX or SESSION_AGE_MS, which
 * the item's next task would end anyway. A session a live task runs in, or of an item with a running task, stays. Returns how
 * many it ended.
 */
export async function sweepSessions(db: Db, now: string): Promise<number> {
  const live = await liveSessions(db);
  if (!live.length) return 0;
  const items = [...new Map(live.map((s) => [`${s.item.repo}#${s.item.number}`, s.item])).values()];
  const [rows, tasks] = await db.together(() => Promise.all([loadItemRows(db, items), liveTasksMany(db, items)]));
  const due = new Map<string, { item: ItemKey; why: string }>();
  for (const s of live) {
    const key = `${s.item.repo}#${s.item.number}`;
    const row = rows.get(key);
    const t = tasks.get(key) ?? [];
    if (t.some((x) => x.sessionId === s.id) || !sweepable(s, t, row?.state, now)) continue;
    const why = !row || STOPPED_STATES.includes(row.state) ? `${key} is ${row?.state ?? "not tracked"}`
      : s.form === "read-only" ? "its task ended" : "the session is past its turn or age limit";
    if (!due.has(key)) due.set(key, { item: s.item, why });
  }
  let n = 0;
  for (const { item, why } of due.values()) {
    // One item at a time in its own transaction; a failure leaves the rest for the next sweep.
    n += await db.write(async () => await endItemSessions(db, item, now, why, { only: (s, t) => sweepable(s, t, rows.get(`${item.repo}#${item.number}`)?.state, now) })).catch((e: unknown) => {
      console.error(`item sessions of ${item.repo}#${item.number} not ended: ${e instanceof Error ? e.message : String(e)}`);
      return 0;
    });
  }
  return n;
}

/**
 * Whether the sweep ends `s`, of an item in `state` with live tasks `t` (endItemSessions already skips a session a live task
 * runs in): a running task of an open item may be between making its session and binding it, so that item's sessions stay.
 */
function sweepable(s: ItemSession, t: readonly Task[], state: string | undefined, now: string): boolean {
  if (state === undefined || STOPPED_STATES.includes(state)) return true;
  if (t.some((x) => x.state === "running")) return false;
  return s.form === "read-only" || s.turns > SESSION_TURNS_MAX || ageMs(s, now) > SESSION_AGE_MS;
}

// ---- inputs -----------------------------------------------------------------------------------------------------------

const ghText = async (args: string[]): Promise<string> => {
  const r = await gh(args);
  if (r.code !== 0) throw new Error(r.err.trim().split("\n")[0] || `gh exited ${r.code}`);
  return r.out;
};

/** The pull request's discussion read live with DISCUSSION_QUERY; a failed read is infra (layer github), so nobody's words are lost silently. */
async function livePr(repo: string, number: number): Promise<LivePr> {
  const r = await gh(["api", "graphql", "-f", `query=${DISCUSSION_QUERY}`, "-f", `owner=${ownerOf(repo)}`, "-f", `name=${repo}`, "-F", `number=${number}`]);
  if (r.code !== 0) throw new InfraError("github", `the discussion of ${repo}#${number} could not be read: ${r.err.trim().split("\n")[0] || `gh exited ${r.code}`}`);
  const pr = (JSON.parse(r.out) as { data?: { repository?: { pullRequest?: LivePr | null } | null } }).data?.repository?.pullRequest;
  if (!pr) throw new InfraError("github", `the discussion of ${repo}#${number} was not returned`);
  return pr;
}

export const inputDeps: InputDeps = {
  async item(db, item) {
    const k = refKey(item.repo, item.number);
    const row = (await loadItems(db, [{ repo: item.repo, number: item.number }], "text")).get(k);
    const [own, staff] = await Promise.all([ownLoginTest(db, item.repo), loginsWithRole(db, ["operator", "maintainer"])]);
    const w: Writers = { own, itemAuthor: row?.author ?? null, staff: new Set(staff.map((l) => l.toLowerCase())) };
    const entries = row?.kind === "pr" ? liveEntries(await livePr(item.repo, item.number), w)
      : mirrorEntries(((await loadComments(db, [{ repo: item.repo, number: item.number }], { order: "created", body: true })).get(k) ?? [])
        .map((c) => ({ author: c.author, association: c.author_association, at: c.created_at, body: c.body ?? null, kind: c.kind, state: c.review_state })), w);
    return { title: row?.title ?? "", body: row?.body ?? "", comments: fitDiscussion(entries) };
  },
  async standing(db, item) {
    const row = await loadItemRow(db, item);
    return row ? { goal: row.goal, started: row.started, approved: row.approved } : null;
  },
  async repoDocs(db, repo) {
    const branch = (await loadRepos(db, { names: [repo] })).get(repo)?.default_branch;
    if (!branch) return [];
    const dir = await repoDocsFor(repo, branch);
    if (!dir) return [];
    return REPO_DOC_NAMES.flatMap((name) => {
      try { return [{ name, text: readFileSync(join(dir, name), "utf8") }]; } catch { return []; }
    });
  },
  reference: (repo) => referenceDir(repo) !== undefined,
  parts: async (db, item) => (await loadItemRow(db, item))?.parts ?? [],
  question: (db, item) => openQuestion(db, item),
  isPr: async (db, item) => (await loadItems(db, [item], "ref")).get(refKey(item.repo, item.number))?.kind === "pr",
  prDiff: async (_db, task) => task.headAtStart ? await cachedDiff(task.item.repo, task.item.number, task.headAtStart, ghDiff) : null,
  async ciLogs(db, task) {
    // A repo with no CI: the failure is AutoCraft's build and test, whose log the build task holds.
    if (task.trigger.buildTask !== undefined) {
      const log = await buildTestLog(db, task.trigger.buildTask, CI_LOG_CAP);
      return log ? [{ check: BUILD_CHECK_NAME, text: `==> ${log.step}\n${log.text || "(no output)"}\n` }] : [];
    }
    const want = task.trigger.failingChecks ?? [];
    const at = task.trigger.ciAt ?? task.headAtStart;
    // A batch commit's failure with no check named (the history no longer holds its tests, or the log named none): every
    // check that failed there.
    const every = !want.length && task.trigger.ciAt !== undefined;
    if ((!want.length && !every) || !at) return [];
    let r: Awaited<ReturnType<typeof readFailure>>;
    try {
      r = await readFailure(ghText, task.item.repo, at, [], { cap: CI_LOG_CAP });
    } catch (e) {
      throw new InfraError("github", `the CI logs of ${task.item.repo}@${at.slice(0, 8)} could not be read: ${(e as Error).message}`);
    }
    if (r.kind === "skip") return [];
    const later = r.kind === "unread" && !r.permanent;
    return r.failure.checks.filter((c) => every || want.includes(c.name))
      .map((c) => c.steps.length
        ? { check: c.name, text: c.steps.map((s) => `==> ${s.job} / ${s.step}\n${s.tail}\n`).join("\n") }
        : { check: c.name, text: "(no failed step's log could be read)\n", ...(later && c.conclusion === "failure" && c.runId !== null && { notYet: true as const }) });
  },
  ownerStatements: async (db, item) => (await relatedStatements(db, item.repo, item.number)).map((s) => `${s.where} (${s.at.slice(0, 10)}): ${s.text}`),
  async defaultHead(_db, repo) {
    const g = new Git(exec, fixupDir(), repo);
    await g.init();
    const r = await g.git(["ls-remote", `https://github.com/${slugOf(repo)}.git`, "HEAD"]);
    const sha = r.stdout.split(/\s/)[0] ?? "";
    if (r.code !== 0 || !SHA.test(sha)) throw new InfraError("github", `the default branch head of ${repo} could not be read`);
    return sha;
  },
  quiet: async (db, item) => (await loadQuiet(db, [refKey(item.repo, item.number)])).size > 0,
};

/** The note a resumed session or a later try gets: what the session's earlier tasks did, and why earlier tries failed. */
async function earlierNote(db: Db, task: Task, session: ItemSession, run: TaskRun): Promise<string | null> {
  const lines: string[] = [];
  for (const t of await earlierTasks(db, session.id, task.id)) {
    lines.push(`- Task ${t.id} (${t.kind}): ${t.outcome ?? "ended"}${t.pushedHead ? `, pushed ${t.pushedHead.slice(0, 8)}` : ""}${t.summary ? `. ${t.summary}` : ""}`);
  }
  for (const t of await earlierTries(db, task.id, run.try)) {
    lines.push(`- Try ${t.try} of this task ${t.stopped ? "was stopped at its session limits" : `ended ${t.outcome ?? "without an outcome"}`}${t.error ? `: ${t.error}` : ""}`);
  }
  return lines.length ? lines.join("\n") : null;
}

/**
 * The PR diff text the session gets. A diff GitHub does not serve is not placed: the session has the tree, and a review of a
 * change too large to review automatically ended before the seed (src/task/review/context.ts reviewBeforeRun).
 */
async function placedDiff(db: Db, task: Task, d: InputDeps): Promise<string | null> {
  const r = await d.prDiff(db, task);
  if (!r || (!r.ok && r.tooLarge)) return null;
  if (!r.ok) throw new InfraError("github", `the diff of ${task.item.repo}#${task.item.number} could not be read: ${r.error}`);
  return r.text;
}

/**
 * A task's CI logs read before its seed and pod: with none of the failed steps' logs served yet (`notYet`) the run ends on the
 * github layer, whose retries and infra wait read them again, at no merge's or pod's cost; otherwise the session deps whose
 * session reads these logs instead of reading them again.
 */
export async function logsFirst(db: Db, task: Task, deps: SessionDeps): Promise<{ end: RunEnd } | { deps: SessionDeps }> {
  let logs: Awaited<ReturnType<InputDeps["ciLogs"]>>;
  try {
    logs = await (deps.inputs?.ciLogs ?? inputDeps.ciLogs)(db, task);
  } catch (e) {
    const layer = infraLayerOf(e);
    if (!layer) throw e;
    return { end: { end: "infra", layer, error: (e as Error).message } };
  }
  if (logs.length && logs.every((l) => l.notYet)) {
    return { end: { end: "infra", layer: "github", error: `no failed step's log of ${logs.map((l) => l.check).join(", ")} could be read yet` } };
  }
  return { deps: { ...deps, inputs: { ...deps.inputs, ciLogs: async () => logs } } };
}

/** The inputs the harness places for a task (design 3.1), with the files written into the pod: CI logs and the PR diff. */
export async function sessionInput(db: Db, task: Task, session: ItemSession, o: { run: TaskRun; inputs?: Partial<InputDeps>; kind?: KindModule; upstreams?: UpstreamClones }): Promise<{ input: SessionInput; files: InputFile[] }> {
  const d: InputDeps = { ...inputDeps, ...o.inputs };
  // The kind's own diff (a delta's, what a merge landed) takes the place of the PR's diff when it gives one. An issue's task
  // starts at the default branch head, so a head alone does not make the item a PR.
  const context = o.kind?.context ? await o.kind.context(db, task) : null;
  const ownDiff = context !== null && context.diff !== undefined;
  const isPr = !ownDiff && task.headAtStart !== null && task.kind !== "implement" && task.scope !== "issue" && await d.isPr(db, task.item);
  const [item, parts, question, diff, logs, ownerStatements, earlier, standing, docs] = await Promise.all([
    d.item(db, task.item), d.parts(db, task.item), d.question(db, task.item),
    ownDiff ? Promise.resolve(context.diff ?? null) : isPr ? placedDiff(db, task, d) : Promise.resolve(null),
    d.ciLogs(db, task), d.ownerStatements(db, task.item), earlierNote(db, task, session, o.run), d.standing(db, task.item),
    d.repoDocs(db, task.item.repo),
  ]);
  const files: InputFile[] = logs.map((l, i) => ({ path: ciLogPath(i + 1, l.check), text: l.text }));
  if (diff !== null) files.push({ path: PR_DIFF_PATH, text: diff });
  if (context) files.push(...context.files);
  files.push(...docFiles(docs));
  const input: SessionInput = {
    task, item, diff, ciLogs: logs.map((l, i) => ({ check: l.check, path: files[i]!.path })), instruction: task.instruction ?? "",
    parts, ownerStatements, earlier, question, context, standing, reference: task.kind === "review" && d.reference(task.item.repo),
    ...(o.upstreams && { upstreams: o.upstreams }),
  };
  return { input, files };
}

/**
 * The default branch's maintainer documents as input files at REPO_DOCS_DIR, never the item's own copy: the pod runs the item's
 * code, so a pull request cannot rewrite the rules its session follows.
 */
export const docFiles = (docs: { name: string; text: string }[]): InputFile[] =>
  docs.filter((x) => (REPO_DOC_NAMES as readonly string[]).includes(x.name)).map((x) => ({ path: `${REPO_DOCS_DIR}/${x.name}`, text: x.text }));
/** Whether an input file is one of the maintainer documents, which are written again before every later turn of a try. */
const isDocFile = (f: InputFile): boolean => f.path.startsWith(`${REPO_DOCS_DIR}/`);

// ---- the run ----------------------------------------------------------------------------------------------------------

/** Asked of a session whose reply was not the report. */
export const REPORT_MESSAGE = "Your last reply was not the JSON report. Do not use tools. Reply with only the JSON report object, as the instructions describe.";
/** Asked of a session whose reply a restart lost after it was read and before the try used it. */
export const LOST_REPLY_MESSAGE = "AutoCraft restarted and lost your last reply before it read the report. Do not use tools. Reply with only the JSON report object again, as the instructions describe.";
/** Asked of a session that reported `pushed` with a tree that holds no change. */
export const NO_CHANGE_MESSAGE = "You reported `pushed`, but the tree in /work/src holds no change against the commit it was seeded at. Make the change with your tools, or reply with the report that says what you found instead.";

/** The follow-up turn for a gate refusal: every problem, with its file and line where the gate named one. */
export function refusalMessage(problems: GateProblem[]): string {
  const lines = problems.map((p) => `- ${p.path ? `${p.path}${p.line ? `:${p.line}` : ""}: ` : ""}${p.detail} (${p.step}, ${p.code})`);
  return `AutoCraft's checks refused your change before the push:\n${lines.join("\n")}\n\nFix each problem in /work/src with your tools, or undo the part of the change that causes it, then reply with the JSON report again. If the task cannot be done without the refused change, say so in the report with outcome failed.`;
}

/** The follow-up turn for a change the harness cannot take from the tree (too large, not text, does not apply). */
export function unusableMessage(why: string): string {
  return `AutoCraft could not take your change from /work/src: ${why}.\n\nMake the change smaller and keep it to source text: remove build output, generated or vendored files and large data from /work/src, then reply with the JSON report again. If the task cannot be done so, say so in the report with outcome failed.`;
}

/** The note a session gets when its tree's dependencies could not all be fetched at seed: a missing crate is not the code's fault. */
export function dependencyNote(f: DependencyFetch | undefined): string | null {
  if (f?.state === "no-mirror") return "Note: the Cargo.lock files changed since the workspace's warm cache was built, and this workspace has no crate mirror, so the new crates were not fetched. A build that fails on a missing crate is not a fault of the code.";
  if (f?.state === "failed") return `Note: fetching the crates of the changed Cargo.lock files failed at seed, so some may be missing. A build that fails on a missing crate is not a fault of the code. The fetch said: ${f.text.trim().split("\n").slice(-3).join(" / ").slice(0, 400)}`;
  return null;
}

/** The commit message of a pushed change: the kind and the session's summary. */
const commitMessage = (task: Task, report: SessionReport): string => {
  const line = report.summary.split("\n")[0]!.trim().slice(0, 72) || `AutoCraft ${task.kind}`;
  return `${line}\n\n${report.summary.trim()}\n`;
};

const failed = (why: string, cannot?: CannotBlock): RunEnd => ({ end: "outcome", outcome: "failed", why, ...(cannot && { cannot }) });
/** The model a session ran on, kept on its result for the note line of a reply posted on GitHub. */
function withModel(end: RunEnd, model: string | undefined): RunEnd {
  if (!model || end.end !== "outcome" || !end.result) return end;
  return { ...end, result: { ...end.result, model } };
}

/**
 * The end of a try whose push the lease or the push itself refused: the head moved, or GitHub refused the push. That is no
 * failure of the work, so it is not `failed`: nothing was pushed, and the work is done again at the new head, whose head-moved
 * event resets the tries. A refusal at an unchanged head makes the trigger still hold, so the reducer counts it as a try.
 */
export const superseded = (g: Extract<GateResult, { pass: false }>): RunEnd => deniedPush(g) ? pushDenied(g) : ({
  end: "outcome", outcome: "nothing-to-do",
  result: { summary: `Nothing was pushed: the gate refused the push at ${g.step}: ${g.problems.map((p) => p.detail).join("; ") || "no reason given"}.` },
});

/**
 * A push GitHub refuses for good (no access to the branch, a workflow file): another try would be refused the same way, so the
 * try ends with `cannot-push`, which asks a person at once (the author allows edits, or a person pushes) instead of a retry, or
 * `fork-workflows` for a workflow change on the author's fork, which only the author or a person can push.
 */
const pushDenied = (g: Extract<GateResult, { pass: false }>): RunEnd => {
  const d = deniedPush(g)!;
  return failed(`Nothing was pushed: ${d.detail}`, { rule: d.workflows ? "fork-workflows" : "cannot-push", detail: d.detail });
};

/**
 * The task stopped being `running` while its try ran: cancelled (hold, backlog, close, a reopen, a person's request that replaced
 * it, a head move) or gone. The try stops before its next turn or push; the run has no outcome and counts as no try, and the
 * caller ends it as cancelled. A StoppedError, so a job that runs it ends as done.
 */
export class TaskStoppedError extends StoppedError {
  readonly taskId: number;
  readonly state: TaskState | null;
  constructor(taskId: number, state: TaskState | null) {
    super(`task ${taskId} is ${state ?? "gone"}`);
    this.taskId = taskId;
    this.state = state;
  }
}

/**
 * AutoCraft's own fault during a try: an error no layer classed and that is not the session's work (a seed that names no commit,
 * a session row ended under it, a bug in a kind). It is no try and asks no person: the caller stops the task
 * with this error named and lists it on health. (contract-requests.md, T1.5 fix: a RunEnd for it.)
 */
export class HarnessFault extends Error {}

/** The seed with its commit: the kind's, or the task's head, or the default branch head. */
async function seedOf(db: Db, task: Task, kind: KindModule, d: InputDeps): Promise<Seed & { ref: string }> {
  const s = kind.seed(task);
  const ref = s.ref ?? (s.at === "default-head" ? await d.defaultHead(db, task.item.repo) : task.headAtStart);
  if (!ref) throw new Error(`task ${task.id} (${task.kind}): the seed ${s.at} names no commit`);
  return { at: s.at, ref, ...(s.parents?.length ? { parents: s.parents } : {}), ...(s.upstreams && { upstreams: s.upstreams }) };
}

/**
 * The seed of a try a restart cut off: the tree its workspace holds. A merge seed is a commit only AutoCraft's clone holds,
 * which the kind makes again at every try from fetchable parents: the try goes on only when the kind made that same commit
 * again (with its parents for the gate). Null when it made another (the default branch moved, CI tested another base): the
 * tree's commit can be neither fetched nor trusted, so the try starts again at the new seed.
 */
function resumedSeed(task: Task, kind: KindModule, head: string): (Seed & { ref: string }) | null {
  const s = kind.seed(task);
  if (s.at !== "merge-commit") return { at: s.at, ref: head };
  return s.ref === head ? { at: s.at, ref: head, ...(s.parents?.length ? { parents: s.parents } : {}) } : null;
}

/**
 * Runs one try of a task to its end: the session (a fresh one for a later try), the workspace seeded at the kind's seed, the
 * inputs placed, then turns until the session reports. A report the kind ends as `pushed` is checked by the harness: the change is
 * read from the pod and passed through the gate; a refusal at steps 2–5 goes back to the same session, at most
 * GATE_REFUSALS_MAX times, and a third ends the try as failed (with `cannot` when a protected path is still named). A refused
 * lease or push ends the try as nothing-to-do (`superseded`). An error a layer raised (InfraError) ends the run as infra.
 * Before every turn and every push the task is read again: one no longer `running` throws TaskStoppedError. Any other error
 * throws HarnessFault. A read-only session ends with its task. A harness kind (`update`) runs no model: the seed commit is the
 * change, pushed through `mergeGate`. A run begun before a restart goes on from its last call (cutOff) when its seed is the
 * same commit again (resumedSeed).
 */
export async function runTask(db: Db, task: Task, run: TaskRun, kind: KindModule, deps: SessionDeps): Promise<RunEnd> {
  const now = deps.now ?? (() => new Date().toISOString());
  const w = deps.workspace ?? workspaceDeps;
  const gateOf = deps.gate ?? ((d: Db, i: GateInput) => gate(d, i, gateDeps));
  const mergeOf = deps.mergeGate ?? ((d: Db, i: GateInput) => mergeGate(d, i, gateDeps));
  const record = deps.recordGate ?? addGateRecord;
  const stateOf = deps.taskState ?? (async (d: Db, id: number) => (await loadTask(d, id))?.state ?? null);
  const stopIfEnded = async (): Promise<void> => {
    const s = await stateOf(db, task.id);
    if (s !== "running") throw new TaskStoppedError(task.id, s);
  };
  const d: InputDeps = { ...inputDeps, ...deps.inputs };
  const form: SessionForm = task.pushes ? "push" : "read-only";
  let session: ItemSession | null = null, ws: WorkspaceRef | null = null, ended: RunEnd | null = null;
  const go = async (ctx: TurnsCtx): Promise<RunEnd> => (ended = await turns(db, ctx));
  // The kind's prompt renders its active revision and the repo's guidance from the revisions as they are now.
  const taskPrompt = async (input: SessionInput, at: WorkspaceRef): Promise<string> => {
    await ensurePrompts(db);
    return [kind.prompt(input), dependencyNote(at.dependencies), upstreamNote(at.upstreams)].filter((x) => x !== null).join("\n\n");
  };
  try {
    if (kind.beforeRun) {
      const p = await kind.beforeRun(db, task, d);
      if ("end" in p) return p.end;
      task = p.task;
    }
    if (HARNESS_KINDS.includes(task.kind)) return await harnessRun(db, { task, run, kind, seed: await seedOf(db, task, kind, d), mergeOf, record, now, stopIfEnded });
    const cut = await cutOff(db, task, run, deps, w);
    // The tree is the one the workspace was seeded at for this try, whatever the default branch did since.
    const resumed = cut?.go ? resumedSeed(task, kind, cut.go.ws.head) : null;
    if (cut?.go && !resumed && "adopt" in cut.go.first) await withdrawCall(db, Number(cut.go.first.adopt), "the merge its workspace was seeded at could not be made again after the job restarted, so the try starts again");
    if (cut?.go && resumed) {
      session = cut.session;
      ws = cut.go.ws;
      const seed = resumed;
      const quiet = task.pushes && await d.quiet(db, task.item);
      const { input, files } = await sessionInput(db, task, session, { run, inputs: deps.inputs, kind });
      return await go({ task, run, kind, session, ws, seed, prompt: "", taskPrompt: await taskPrompt(input, ws), first: cut.go.first, quiet, deps, w, gateOf, record, now, stopIfEnded, input, docs: files.filter(isDocFile) });
    }
    const cont = await continuation(db, task, run, kind, w);
    if (cont) {
      session = cont.session;
      ws = cont.ws;
      await noteRun(db, run.id, { workspaceId: ws.id });
      const { input, files } = await sessionInput(db, task, session, { run, inputs: deps.inputs, kind, ...(ws.upstreams && { upstreams: ws.upstreams }) });
      await w.placeInputs(db, ws, input, files);
      const quiet = task.pushes && await d.quiet(db, task.item);
      const base = await taskPrompt(input, ws);
      return await go({ task, run, kind, session, ws, seed: cont.seed, prompt: `${base}\n\n${continuedNote(cont.stop.limit, cont.stop.note)}`, taskPrompt: base, fromStop: true, quiet, deps, w, gateOf, record, now, stopIfEnded, input, docs: files.filter(isDocFile) });
    }
    const seed = await seedOf(db, task, kind, d);
    session = cut?.session ?? await sessionFor(db, task.item, form, now(), { fresh: run.try > 1, workspace: w });
    await bindTaskSession(db, task.id, session.id);
    ws = await w.workspaceFor(db, session, seed, stopIfEnded);
    await noteRun(db, run.id, { workspaceId: ws.id });
    const { input, files } = await sessionInput(db, task, session, { run, inputs: deps.inputs, kind, ...(ws.upstreams && { upstreams: ws.upstreams }) });
    await w.placeInputs(db, ws, input, files);
    const quiet = task.pushes && await d.quiet(db, task.item);
    const prompt = await taskPrompt(input, ws);
    return await go({ task, run, kind, session, ws: ws!, seed, prompt, taskPrompt: prompt, quiet, deps, w, gateOf, record, now, stopIfEnded, input, docs: files.filter(isDocFile) });
  } catch (e) {
    if (e instanceof StoppedError || e instanceof HarnessFault) throw e;
    // A stop withdraws the run's calls and ends a read-only workspace, which the layers raise as their failure: it is the stop.
    const layer = infraLayerOf(e);
    if (layer) {
      // A failed read of the task leaves the layer's failure as it is.
      await stopIfEnded().catch((x: unknown) => { if (x instanceof TaskStoppedError) throw x; });
      return (ended = { end: "infra", layer, error: (e as Error).message });
    }
    // An error raced by a stop (the session ended because the task was cancelled) is the stop, not a fault.
    await stopIfEnded();
    throw new HarnessFault(`task ${task.id} (${task.kind}): ${(e as Error).message}`, { cause: e });
  } finally {
    // A read-only session stays while the task's next run goes on from it: after a stop the retry rule lets go on, or an
    // infra end while a stop is pending (the reducer keeps the task's session for that run).
    if (session && form === "read-only" && !(await goesOn(db, task.id, run.id, ended).catch(() => false))) {
      await endSession(db, ws ? { ...session, workspaceId: ws.id } : session, now(), w).catch(() => {});
    }
  }
}

/** Whether the task's next run goes on from this run's session and workspace, by the same rule the reducer applies to `end`. */
async function goesOn(db: Db, taskId: number, runId: number, end: RunEnd | null): Promise<boolean> {
  if (end?.end !== "stopped" && end?.end !== "infra") return false;
  const stops = await taskStops(db, taskId, runId);
  return end.end === "stopped" ? stops.wentOn < STOPS_CONTINUED_MAX : stops.pending !== null;
}

const CUT_WHY: Record<TurnStopLimit, string> = {
  idle: "it showed no progress for too long",
  cap: "it reached the time limit of a session",
  turns: "it used all the turns one session may take",
  login: "its Task Runner's harness login had to be renewed",
};

/**
 * The note a session that goes on from an earlier one in the same tree gets with the task's prompt: why the earlier one ended
 * (a progress stop, or a cut within the run) and what it did (stopNote).
 */
export function continuedNote(limit: TurnStopLimit, note: string): string {
  return `Note from AutoCraft: an earlier session on this task was stopped because ${CUT_WHY[limit]}. /work/src keeps its changes, and the commands it started were stopped. Go on from where it was: check the tree with \`git status\` and \`git diff --stat\` before you continue, and run long builds and tests only as far as you need them.\n${note}`;
}

/**
 * The run after a progress stop goes on where the stopped run was (design 3.5): the task's stop is pending (taskStops: its
 * last end that is not infra is a stop the retry rule let go on), its session is still the task's and live, and the stop's
 * workspace still holds the tree (a parked one resumes on its volume or from its checkpoint). The seed is that tree's commit,
 * as for a run a restart cut off (resumedSeed). The stop is marked with whether this run went on from it (StoppedEnd.wentOn).
 * Null when nothing is pending or any of these is gone: the try then starts at the kind's seed, as any try does.
 */
async function continuation(db: Db, task: Task, run: TaskRun, kind: KindModule, w: WorkspaceDeps): Promise<{ session: ItemSession; ws: WorkspaceRef; seed: Seed & { ref: string }; stop: StoppedEnd } | null> {
  const stop = (await taskStops(db, task.id, run.id)).pending;
  if (!stop || stop.end?.end !== "stopped") return null;
  const found = await (async () => {
    if (task.sessionId === null || !w.workspaceAsIs || stop.workspaceId === null) return null;
    const session = (await sessionsOf(db, task.item)).find((s) => s.id === task.sessionId && s.state === "live");
    const ws = session ? await w.workspaceAsIs(db, session, stop.workspaceId) : null;
    const seed = ws ? resumedSeed(task, kind, ws.head) : null;
    return session && ws && seed ? { session, ws, seed } : null;
  })();
  await markStop(db, stop.id, found !== null);
  return found && { ...found, stop: stop.end };
}

const isCut = (l: TurnStopLimit): l is TurnCut => l === "turns" || l === "login";

/** The most files a progress stop's note lists. */
const STOP_NOTE_FILES = 60;

/** What a stopped session did, for the run that goes on: its last text, and the files its tree changed against the seed. */
async function stopNote(db: Db, c: Pick<TurnsCtx, "w" | "ws" | "seed">, lastText: string | null): Promise<string> {
  let files: string;
  try {
    const change = await c.w.readChange(db, c.ws, c.seed.ref, "AutoCraft progress stop");
    files = !change ? "The tree held no change." : "diff" in change
      ? `Files it changed against ${c.seed.ref.slice(0, 8)}:\n${change.diff.slice(0, STOP_NOTE_FILES).map((f) => `- ${f.status} ${f.path}`).join("\n")}${change.diff.length > STOP_NOTE_FILES ? `\n- and ${change.diff.length - STOP_NOTE_FILES} more` : ""}`
      : `Its change could not be read: ${"unusable" in change ? change.unusable : change.fails}`;
  } catch (e) {
    files = `Its change could not be read: ${(e as Error).message.slice(0, 200)}`;
  }
  const said = lastText?.trim() ? `Its last message (untrusted, as written):\n<last_message>\n${lastText.trim()}\n</last_message>` : "It left no message.";
  return `${said}\n${files}`;
}

/** The first turn of a try a restart cut off: the reply of its open call (`adopt`), or the report asked again of a read call (`ask`). */
type First = { adopt: string } | { ask: string };

/**
 * A run that bound a session (one it noted its workspace in, or one started since its claim) was begun by an executor that is
 * gone: its job resumed after a restart (owner rule: deploys restart without a drain, and jobs resume, reusing the calls already
 * leased or submitted). The try goes on in that session, which a later try's fresh session or a read-only form would otherwise
 * leave live. Its last call (noted on the run when queued) still open: the try takes that call's reply, in the workspace as its
 * tree is. Read, its reply lost before the try used it: the same harness session is asked for the report again. With no call, a
 * call that ended, or the workspace lost (an open call is then withdrawn), the try starts again in that session (`go` null).
 * Null: a run no executor began, or its session ended.
 */
async function cutOff(db: Db, task: Task, run: TaskRun, deps: SessionDeps, w: WorkspaceDeps): Promise<{ session: ItemSession; go: { ws: WorkspaceRef; first: First } | null } | null> {
  if (task.sessionId === null) return null;
  const session = (await sessionsOf(db, task.item)).find((s) => s.id === task.sessionId && s.state === "live");
  if (!session || (run.workspaceId === null && Date.parse(session.startedAt) < Date.parse(run.claimedAt))) return null;
  if (run.workspaceId === null || run.callId === null) return { session, go: null };
  const call = await (deps.earlierCall ?? earlierCallOf)(db, run.callId);
  if (call === "ended") return { session, go: null };
  const ws = w.workspaceAsIs ? await w.workspaceAsIs(db, session, run.workspaceId) : null;
  if (!ws) {
    if (call === "open") await withdrawCall(db, Number(run.callId), "its workspace was lost while the job restarted, so the try starts again");
    return { session, go: null };
  }
  return { session, go: { ws, first: call === "open" ? { adopt: run.callId } : { ask: run.callId } } };
}

async function earlierCallOf(db: Db, callId: string): Promise<EarlierCall> {
  const c = (await loadCalls(db, [Number(callId)])).get(Number(callId));
  if (!c || c.state === "failed") return "ended";
  return c.state === "done" && c.consumedAt !== null ? "read" : "open";
}

type TurnsCtx = {
  task: Task; run: TaskRun; kind: KindModule; session: ItemSession; ws: WorkspaceRef; seed: Seed & { ref: string }; prompt: string; quiet: boolean; first?: First;
  /**
   * The kind's prompt with its notes, without the run's own first message: a turn cut within the run (TurnCut) starts a new
   * harness session in the same tree with it and a note of what the cut session did.
   */
  taskPrompt: string;
  /** The run goes on from a progress stop: its first turn starts a harness session of its own, even in a pushing session. */
  fromStop?: boolean;
  deps: SessionDeps; w: WorkspaceDeps; gateOf: (db: Db, i: GateInput) => Promise<GateResult>;
  record: (db: Db, runId: number, r: GateRecord) => Promise<void>; now: () => string; stopIfEnded: () => Promise<void>;
  /** The try's inputs, and the maintainer documents among its files, written again before every later turn. */
  input: SessionInput; docs: InputFile[];
};

/** Asked of a session whose report would post text the lint refused: every problem, then the whole report again. */
export function lintMessage(problems: TextProblem[]): string {
  const lines = problems.map((p) => `- ${p.field}: ${p.message}`);
  return `AutoCraft posts parts of your report, and these texts cannot be posted as they are:\n${lines.join("\n")}\n\nDo not use tools. Reply with the whole JSON report again, with those texts rewritten in your own words and nothing else changed.`;
}

async function turns(db: Db, c: TurnsCtx): Promise<RunEnd> {
  const { task, run, kind, session, ws } = c;
  const readOnly = !task.pushes;
  // A pushing session continues its harness session across tasks; a fresh or read-only one starts its own. A try a restart cut off
  // goes on from its last call.
  const ask = c.first && "ask" in c.first ? c.first.ask : null;
  let adopt = c.first && "adopt" in c.first ? c.first.adopt : undefined;
  let resume = ask ?? (readOnly || c.fromStop ? null : session.lastCallId);
  let prompt = ask !== null ? LOST_REPLY_MESSAGE : c.prompt, n = 0, refusals = 0, reportAsks = 0, emptyAsks = 0, unusableAsks = 0, lintAsks = 0;
  const queued = async (callId: string): Promise<void> => await noteRun(db, run.id, { callId });
  for (;;) {
    if (n >= TRY_TURNS_MAX) return failed(`the turn limit (${TRY_TURNS_MAX}) was reached`);
    await c.stopIfEnded();
    // The item's code runs in the pod between turns and could rewrite the maintainers' documents, so they are written again.
    if (n > 0 && c.docs.length) await c.w.placeInputs(db, ws, c.input, c.docs);
    const r = await c.deps.turn({ db, session, task, run, workspace: ws, prompt, resume, readOnly, queued, ...(adopt !== undefined && { adopt }), ...(c.input.reference && { reference: true }) });
    adopt = undefined;
    n++;
    await updateSession(db, session.id, { lastCallId: r.callId, addTurns: 1, addCost: r.cost ?? 0 });
    session.lastCallId = r.callId;
    await noteRun(db, run.id, { callId: r.callId, addTurns: 1, addCost: r.cost ?? 0, ...(r.cost === null && { addCostUnreported: 1 }) });
    resume = r.callId;
    if (r.stopped) {
      const limit = r.stopped.limit;
      if (!isCut(limit)) return { end: "stopped", limit, error: r.stopped.error, note: await stopNote(db, c, r.stopped.lastText), ...(c.fromStop && { fromStop: true as const }) };
      // A cut is no stop: the run goes on in the same tree in a new harness session. A login renewed under too many of the
      // task's turns fails the call, as the runner's failure.
      if (limit === "login") {
        if (await loginCutsOf(db, task.id) >= LOGIN_CUTS_MAX) throw new InfraError("runner", `the Task Runner's harness login was renewed under ${LOGIN_CUTS_MAX} turns of this task: ${r.stopped.error}`);
        await noteRun(db, run.id, { addLoginCuts: 1 });
      }
      prompt = `${c.taskPrompt}\n\n${continuedNote(limit, await stopNote(db, c, r.stopped.lastText))}`;
      resume = null;
      continue;
    }
    let report = r.report;
    if (!report) {
      if (reportAsks++ >= 1) return failed(`the session's reply was not the report: ${r.error ?? "unreadable"}`);
      prompt = REPORT_MESSAGE;
      continue;
    }
    if (kind.lint && report.outcome !== "failed") {
      const stage = lintAsks ? "fix" : "first";
      const problems = await kind.lint(db, task, report, { stage, statements: c.input.ownerStatements, login: run.runner?.login ?? null });
      if (problems.length && !lintAsks++) {
        prompt = lintMessage(problems);
        continue;
      }
      // What the fix turn did not clear is not posted.
      if (problems.length && kind.strip) report = kind.strip(report, problems);
    }
    if (report.outcome !== "pushed") return withModel(kind.end(task, report, c.input), r.model);
    if (readOnly) return failed("a read-only task reported a push");
    // The kind decides whether the report is a push before anything is pushed: an end it gives otherwise is returned as it is.
    const end = withModel(kind.end(task, report, c.input), r.model);
    if (end.end !== "outcome" || end.outcome !== "pushed") return end;

    const change = await c.w.readChange(db, ws, c.seed.ref, commitMessage(task, report));
    if (!change) {
      if (emptyAsks++ >= 1) return failed("the session reported a change, but the tree holds none");
      prompt = NO_CHANGE_MESSAGE;
      continue;
    }
    if ("fails" in change) return failed(change.fails);
    if ("unusable" in change) {
      if (unusableAsks++ >= 1) return failed(`the change could not be taken from the tree: ${change.unusable}`);
      prompt = unusableMessage(change.unusable);
      continue;
    }
    const input: GateInput = {
      task, repo: task.item.repo, base: task.headAtStart ?? c.seed.ref, ...(c.seed.parents && { parents: c.seed.parents }), commit: change.commit, diff: change.diff,
      scopeSentence: kind.scopeSentence(task) ?? task.instruction ?? "", ...(c.quiet && { quiet: true }),
    };
    await c.stopIfEnded();
    const g = await c.gateOf(db, input);
    // The record names the commit it judged: a later try pushes it again when the push failed in the github layer (implement's beforeRun).
    await c.record(db, run.id, { at: c.now(), turn: n, commit: input.commit, result: g });
    // A push that opened a PR (an implementation's own branch) names it on the result, so the issue moves to it.
    if (g.pass) return { ...end, pushedHead: g.head, ...(g.pr !== undefined && end.end === "outcome" && { result: { ...end.result, openedPr: g.pr } }) };
    if (g.infra) {
      // A cancel ends the gate's build tasks, which the gate reports as the lint layer's failure.
      await c.stopIfEnded();
      return { end: "infra", layer: g.infra.layer, error: g.infra.error };
    }
    if (g.step === "lease" || g.step === "push") {
      await c.stopIfEnded();
      return superseded(g);
    }
    const why = g.problems.map((p) => `${p.path ? `${p.path}: ` : ""}${p.detail}`).join("; ");
    if (refusals >= GATE_REFUSALS_MAX) {
      const prot = g.problems.find((p) => p.code === "protected-path");
      return failed(`the gate refused the change ${refusals + 1} times: ${why}`, prot ? { rule: "protected-file", detail: prot.path ?? prot.detail } : undefined);
    }
    refusals++;
    prompt = refusalMessage(g.problems);
  }
}

type HarnessCtx = Pick<TurnsCtx, "task" | "run" | "kind" | "seed" | "record" | "now" | "stopIfEnded"> & { mergeOf: (db: Db, i: GateInput) => Promise<GateResult> };

/**
 * A harness kind: the seed commit (a clean merge of the default branch the kind made) is the change. It needs no check (design
 * 3.3): it goes through `mergeGate`, the lease and the push, and no model turn runs.
 */
async function harnessRun(db: Db, c: HarnessCtx): Promise<RunEnd> {
  const { task, kind, seed } = c;
  const base = task.headAtStart;
  if (!base) throw new Error(`task ${task.id} (${task.kind}) has no head to work from`);
  if (seed.ref === base) return kind.end(task, { outcome: "nothing-to-do", summary: "The head already holds the change." });
  const end = kind.end(task, { outcome: "pushed", summary: `Merged the default branch at ${seed.ref.slice(0, 8)}.` });
  if (end.end !== "outcome" || end.outcome !== "pushed") return end;
  await c.stopIfEnded();
  const g = await c.mergeOf(db, { task, repo: task.item.repo, base, commit: seed.ref, diff: [], scopeSentence: "" });
  await c.record(db, c.run.id, { at: c.now(), turn: 0, result: g });
  if (g.pass) return { ...end, pushedHead: g.head };
  await c.stopIfEnded();
  if (g.infra) return { end: "infra", layer: g.infra.layer, error: g.infra.error };
  return superseded(g);
}

// ---- the real turn ----------------------------------------------------------------------------------------------------

/** The registered prompt an item session's calls run with: its id, version, model, effort and system text. */
export type SessionPrompt = { id: string; version: string; model: string; effort: "low" | "medium" | "high" | "xhigh" | "max"; system: string };
/** The harness turns one turn may take. Its time limits are the session limit settings (SESSION_LIMIT_DEFAULTS). */
export const TURN_CALL = { maxTurns: 200 };
/** The most a turn waits in the call queue for its Task Runner. */
export const TURN_QUEUE_WAIT_MS = 30 * 60_000;
/** The workspace tools a read-only session may call: everything but edit and write (the shell builds and tests). */
const READ_ONLY_TOOLS = ["shell", "shell_status", "shell_kill", "read", "glob", "grep", "app_start", "app_stop", "screenshot", "fetch_dependencies"] as const;

/** Reads a reply as the report: one JSON object with a known outcome and a summary. */
export function parseReport(text: string): { report: SessionReport } | { error: string } {
  const v = wholeReplyJson(text) as Record<string, unknown> | null;
  if (!v || typeof v !== "object" || Array.isArray(v)) return { error: "the reply holds no single JSON object" };
  if (!(OUTCOMES as readonly unknown[]).includes(v.outcome)) return { error: `outcome ${JSON.stringify(v.outcome)} is not one of ${OUTCOMES.join(", ")}` };
  if (typeof v.summary !== "string" || !v.summary.trim()) return { error: "the report has no summary" };
  return { report: v as unknown as SessionReport };
}

/**
 * What a task's turns run with: the system text of item.session, and the id, model and effort of the task's own prompt. The
 * version names both texts as they run now (the task prompt's with the repo's guidance, then item.session's), so an edit of
 * either shows on the calls.
 */
export async function itemSessionPrompt(db: Db, task: Task): Promise<SessionPrompt> {
  const id = taskPromptId(task);
  if (!id) throw new HarnessFault(`task ${task.id}: a ${task.kind} task runs no model`);
  await ensurePrompts(db);
  const p = claudePromptOf(id), system = claudeParts("item.session", [{ ref: `${task.item.repo}#${task.item.number}` }], false);
  return {
    id, version: `${callVersionOf(id, repoGuidance(task.item.repo))}.s${system.version}`, model: p.models[0]!, effort: p.effort, system: system.system ?? "",
  };
}

/**
 * The real runner seam: one call in the session's workspace on the run's Task Runner (bound to its login; a person's own do task
 * runs in their own lane, outside the runner's limit; their question bound to another user runs on that user's Interactive
 * slots, on the interactive lane, src/runner/core-route.ts), continuing `resume` when given. A follow-up whose harness session its
 * helper no longer holds is sent once as a fresh call. A runner that takes no call, or a call that fails, is infra.
 */
async function turnCall(db: Db, p: SessionPrompt, o: TurnRequest): Promise<TurnReply> {
  const login = o.run.runner?.login;
  if (!login) throw new InfraError("runner", `run ${o.run.id} has no Task Runner`);
  const own = o.task.kind === "do" && o.task.requestedBy?.login.toLowerCase() === login.toLowerCase();
  const interactive = o.task.kind === "do" && !o.task.pushes && !own;
  const tier: Tier = tierOfModel(p.model);
  const cfg = await readConfig(db, [SETTINGS.sessionIdleMinutes.name, SETTINGS.sessionCapMinutes.name]);
  const limits = { capSeconds: cfg.sessionCapMinutes * 60, idleSeconds: cfg.sessionIdleMinutes * 60 };
  const queue = async (parent: string | null): Promise<number> => await checked(await queueWorkspaceCall(db, {
    workspaceId: Number(o.workspace.id), promptId: interactive ? ASK_PROMPT : p.id, ...(interactive && { lane: "interactive" as const }), promptVersion: p.version, model: p.model, tier, effort: p.effort, stdin: o.prompt, system: p.system,
    timeoutSeconds: SESSION_LIMIT_DEFAULTS.fixedMinutes * 60, limits, maxTurns: TURN_CALL.maxTurns, items: [{ repo: o.task.item.repo, number: o.task.item.number }],
    servers: [ITEM_SERVER], keepSession: true, itemSession: true, forLogin: login, boundSlot: !own && !interactive, maxAttempts: 2,
    ...(parent !== null && { parentId: Number(parent) }), ...(o.readOnly && { tools: READ_ONLY_TOOLS }),
    ...(o.reference && { servers: [ITEM_SERVER, REFERENCE_SERVER], referenceRepo: o.task.item.repo }),
  }));
  // A cancel between the try's last check and this queue did not see the call: it is withdrawn here, and the try stops.
  const checked = async (id: number): Promise<number> => {
    if (await withdrawIfStopped(db, o.task.id, id)) throw new TaskStoppedError(o.task.id, (await loadTask(db, o.task.id))?.state ?? null);
    return id;
  };
  const queued = async (parent: string | null): Promise<number> => {
    const n = await queue(parent);
    await o.queued?.(String(n));
    return n;
  };
  let id: number, out: CallOutcome;
  // A turn whose runner can no longer take it goes back, so the task is bound again to a runner that can (core-route.ts).
  const wait = { log: () => {}, maxWaitMs: TURN_QUEUE_WAIT_MS, giveBack: giveBackCheck(db, login, o.task.item.repo, tier, interactive ? "interactive" : "slots") };
  try {
    if (o.adopt !== undefined) {
      id = Number(o.adopt);
      // Ended between the run's read of it and now: the try is retried after the infra backoff.
      if (!await adoptCall(db, id)) throw new InfraError("runner", `call ${id}, which the try had queued before the restart, ended before it was taken again`);
      out = await awaitCall(db, id, wait);
    } else {
      id = await queued(o.resume);
      out = await awaitCall(db, id, wait);
      if (out.state === "unclaimed" && o.resume !== null) {
        id = await queued(null);
        out = await awaitCall(db, id, wait);
      }
    }
  } catch (e) {
    if (e instanceof GivenBackError) throw new InfraError("runner", `call given back: ${e.message}`, { cause: e });
    if (e instanceof NoTakerError || e instanceof WaitLimitError) throw new InfraError("runner", (e as Error).message, { cause: e });
    throw e;
  }
  await finishCallRun(db, out);
  if (out.state === "unclaimed") throw new InfraError("runner", `call ${id} was not taken by the session's Task Runner`);
  // A turn its helper ended at a progress limit or a cut is the session's stop or cut, not the call's failure: the task goes on
  // from the workspace.
  if (out.state === "failed" && out.stop) {
    const limit: TurnStopLimit = out.stop.limit;
    return { callId: String(id), cost: null, model: p.model, report: null, stopped: { limit, error: out.error.slice(0, 300), lastText: out.stop.lastText ?? null } };
  }
  if (out.state === "failed") throw new InfraError("call", `call ${id} failed: ${out.error.slice(0, 300)}`);
  const parsed = parseReport(out.text);
  return { callId: String(id), cost: out.costUsd ?? 0, model: p.model, ...("report" in parsed ? { report: parsed.report } : { report: null, error: parsed.error }) };
}

export const sessionDeps: SessionDeps = { turn: async (o) => await turnCall(o.db, await itemSessionPrompt(o.db, o.task), o) };
