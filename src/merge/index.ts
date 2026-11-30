// Direct merges: the PRs a merge source picks are merged one at a time straight into the default branch, through the configured
// merge command, with a fresh read of each PR first. No model calls. What may merge is the source's (src/merge/source.ts).
import { baseRefusal, recordLiveBase } from "./base.ts";
import { requiresUpToDate } from "./up-to-date.ts";
import { gitFreshness, type FreshnessRead } from "./fresh.ts";
import type { MergeCall, MergeEvent } from "./adapter.ts";
import type { MergePick, MergeSource } from "./source.ts";
import { BEHIND_REFUSAL, ciAllows, STALE_CI_REFUSAL, UP_TO_DATE_REFUSAL } from "../core/rules.ts";
import { DRAFT_REFUSAL, requiredOf } from "./safe-merge.ts";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ciAt, mainMark, type CiState } from "./ci-state.ts";
import { repoHasNoCi } from "./no-ci.ts";
import { CLI_BY, type By } from "../github/guard.ts";
import { guardRepo, liveOf } from "../github/guard.ts";
import { claimForWork } from "../github/claim.ts";
import { pipelineMe } from "../github/pipeline-account.ts";
import { mergeViaCommand, MERGE_RECORDED_ENV, type Writer } from "../github/write.ts";
import { Client, type Querier } from "../mirror.ts";
import { refreshChecks, type PrChecks } from "../github/pr-checks.ts";
import { liveGateChecked } from "./changes-requested.ts";
import { envVar } from "../env.ts";
import { optionalChecks } from "../optional-checks.ts";
import { excusedChecks } from "../mainci/no-new.ts";
import { jobItem } from "../runner/job-items.ts";
import { authFailure, laneForOperator, noWriteReason, SIGN_IN_REASON, type Lane, type LaneDeps } from "../github/user-lane.ts";
import { ownerOf } from "../owners.ts";
import { readEnvFor } from "../github/read.ts";
import { addAudit } from "../data/control/index.ts";
import { listMerges, loadRunApprovals, recordAttempts } from "../data/merge/index.ts";
import { freeMergeRoom, holdMergeRoom } from "./day-limit.ts";
import { SOON_RETRY_MIN, TRANSIENT_BACKOFF_MIN, UNCLEAR_BACKOFF_MIN } from "./retry.ts";
import { loadChecks, loadLatestMainHeads } from "../data/mirror/index.ts";
import type { AttemptInput } from "../data/merge/types.ts";
import type { FailingTest } from "../item/contract.ts";
import type { Db } from "../db/index.ts";

/** Name of the built-in guarded merge (`autocraft-server safe-merge`); any other `$AUTOCRAFT_MERGE_CMD` is run as an external command that must accept `--head <sha>` and refuse when the PR head differs. */
export const DEFAULT_MERGE_COMMAND = "safe-merge";

/**
 * A PR head whose CI is judged against the red default branch: a batch PR's with `base`, main at its root; `targets`, a red-main PR's
 * (or a car holding one) target failures, which count as red (design 4.4 step 3).
 */
export type MergeAt = { number: number; head: string; base?: string; targets?: readonly FailingTest[] | null };

type CheckLike = { name: string; state: string };

/** The PR's checks as last stored, when they are of `head`. */
async function storedChecks(db: Db, repo: string, number: number, head: string): Promise<CheckLike[]> {
  const row = (await loadChecks(db, [{ repo, number }])).get(`${repo}#${number}`);
  if (!row || row.head_oid !== head) return [];
  try { const v = JSON.parse(row.checks ?? "[]") as unknown; return Array.isArray(v) ? (v as CheckLike[]) : []; } catch { return []; }
}

/**
 * The checks whose failure does not stop PR `at.number` at `at.head`: the repo's optional checks, and its failing checks the core reads
 * as no new failures against the red default branch (src/mainci/no-new.ts excusedChecks; a batch PR's against main at its `base` too).
 * `unread`: a log needed for that reading is not read yet, so none is excused. `checks`: the PR's checks at the head, else the stored ones.
 */
async function allowedFailures(db: Db, repo: string, at: MergeAt, checks?: readonly CheckLike[]): Promise<{ optional: string[]; excused: string[]; unread: boolean }> {
  const [optional, list] = await db.together(() => Promise.all([optionalChecks(db, repo), checks ? Promise.resolve(checks) : storedChecks(db, repo, at.number, at.head)]));
  const failing = list.filter((c) => c.state === "failure" && !optional.includes(c.name)).map((c) => c.name);
  const excused = await excusedChecks(db, repo, { head: at.head, base: at.base ?? null }, failing, at.targets ?? null);
  return { optional, excused: excused === "unknown" ? [] : excused, unread: excused === "unknown" };
}

/**
 * `--allow-failed` for each optional check of the repo and each failing check of PR `at` the core reads as no new failures (allowedFailures),
 * and `--allow-pending` for each optional check, only for the built-in command (another command may not know the flags).
 */
export async function allowFailedArgs(db: Db, repo: string, cmd: string, at: MergeAt): Promise<string[]> {
  if (cmd !== DEFAULT_MERGE_COMMAND) return [];
  const { optional, excused } = await allowedFailures(db, repo, at);
  return [...new Set([...optional, ...excused])].flatMap((n) => ["--allow-failed", n]).concat(optional.flatMap((n) => ["--allow-pending", n]));
}

/** What a refusal adds when the merge command takes no `--allow-failed` but failing checks of the PR are no new failures. */
export async function commandNote(db: Db, repo: string, cmd: string, at: MergeAt): Promise<string> {
  if (cmd === DEFAULT_MERGE_COMMAND) return "";
  const { excused } = await allowedFailures(db, repo, at);
  return excused.length ? ` (${excused.join(", ")} fail${excused.length === 1 ? "s" : ""} only where main fails, but this merge command cannot be told to accept that)` : "";
}
/** A refusal caused by GitHub or the network, not by the PR: tried again after a backoff (TRANSIENT_BACKOFF_MIN), never asked about. */
export const TRANSIENT_REFUSAL = /\b5\d\d\b|timed? ?out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up|rate limit|temporar|unavailable|bad gateway|something went wrong/i;
/**
 * A refusal only a person can clear: a required human or code-owner review, a ruleset or branch rule, merges only through GitHub's own
 * merge queue, a required check that never reports. The PR asks a person (`canClear: false`).
 */
export const PERSON_REFUSAL = /\breviews? (is |are )?required|approving reviews?|code ?owners?|review from|rule violations?|rulesets?\b|repository rules?|base branch policy|protected branch|must be made through|merge queue|required status checks? .*(is|are) expected/i;
/** The merge command's refusals that report the PR's own state (src/merge/safe-merge.ts): they clear with the event that changes it. */
export const STATE_REFUSAL = /REFUSED \S+: (state is|head is|mergeable is|checks not green|no checks have run|no check succeeded|workflow runs not green|PR is a draft)/;

const CLI = fileURLToPath(new URL("../cli.ts", import.meta.url));
const ACTOR = "merge";

export type CommandResult = { code: number; stdout: string; stderr: string };
export type MergeDeps = {
  querier: Querier;
  /** Runs the merge command; throws only when it can't be started. */
  run: (cmd: string, args: string[], env?: Record<string, string>) => Promise<CommandResult>;
  now: () => Date;
  /** The user lane's token source and transports; default: the secrets file's app. */
  lane?: LaneDeps;
  /** `$AUTOCRAFT_MERGE_CMD`, default the built-in `safe-merge`. */
  mergeCommand: string;
  /** Whether the repo's default branch requires up-to-date branches (true, false, null: not read); default: its rules and protection, read through gh. */
  upToDate?: (repo: string, branch: string) => Promise<boolean | null>;
  /** Whether the PR's green CI still holds on the default branch as it is now (src/merge/fresh.ts); absent: its CI is taken as it is. */
  freshness?: FreshnessRead;
};

export type MergeParams = {
  repo: string;
  /** Most merges to attempt in this run. */
  limit?: number;
  /** Default true: only `dryRun: false` merges, assigns or asks. */
  dryRun?: boolean;
  /** Only PRs this accepts are merged. */
  only?: (e: MergePick) => boolean;
  /** Called with the running count of PRs merged, after each merge. */
  onMerged?: (merged: number) => void;
  /** Who asked; default: an operator at the command line. */
  by?: By;
  /** Told what happened to each PR tried (the item core's merge events), awaited before the run goes on. */
  report?: (e: MergeEvent) => void | Promise<void>;
  /** What a merge call made in this run is checked live by; with it each call is reported started (and the report awaited) before it is made. */
  call?: MergeCall;
};

export type MergeSummary = {
  runId: string; repo: string; dryRun: boolean;
  /** PRs tried (or, in a dry run, that would be). */
  attempted: string[]; merged: string[]; refused: { ref: string; reason: string }[];
  /** PRs merged on their CI as it was because whether it still holds on the default branch could not be read. */
  freshnessUnknown: string[];
};

export async function spawnRun(cmd: string, args: string[], env?: Record<string, string>, replaceEnv = false): Promise<CommandResult> {
  // Without an environment of its own, a gh command reads and writes as the current identity (the app's token under `app`).
  const own = env ? undefined : await readEnvFor(cmd, args);
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], env: own ?? (env ? (replaceEnv ? env : { ...process.env, ...env }) : process.env) });
    let stdout = "", stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("error", reject);
    p.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

/** Runs the merge command; the built-in name runs `autocraft-server safe-merge` from this checkout. */
export function mergeRun(cmd: string, args: string[], env?: Record<string, string>): Promise<CommandResult> {
  // With `env` (a user's token set) the child gets exactly that environment: no box token is left in it.
  return cmd === DEFAULT_MERGE_COMMAND ? spawnRun(process.execPath, ["--no-warnings", CLI, "safe-merge", ...args], { ...env, [MERGE_RECORDED_ENV]: "1" }, !!env) : spawnRun(cmd, args, env, !!env);
}

export function defaultDeps(): MergeDeps {
  return { querier: new Client(1000), run: mergeRun, now: () => new Date(), mergeCommand: envVar("MERGE_CMD") || DEFAULT_MERGE_COMMAND, freshness: gitFreshness() };
}

const refOf = (e: { repo: string; number: number }) => `${e.repo}#${e.number}`;
const short = (sha: string) => sha.slice(0, 7);
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 300);

// ---- GitHub reads ----

/** `mergeState`: GitHub's merge state status (BEHIND: the base has commits the head lacks), null when not reported. */
export type PrInfo = { id: string; head: string; state: string; assignees: string[]; authors: number; commits: number; baseRef: string; mergeState: string | null };

export const PR_INFO_QUERY = `query($owner: String!, $name: String!, $n: Int!) {
  rateLimit { cost remaining resetAt }
  repository(owner: $owner, name: $name) {
    pullRequest(number: $n) {
      id headRefOid baseRefName state mergeStateStatus
      assignees(first: 10) { nodes { login } }
      commits(first: 100) { totalCount nodes { commit { authors(first: 10) { nodes { email name user { login } } } } } }
    }
  }
}`;

type InfoNode = {
  id: string; headRefOid: string; baseRefName: string; state: string; mergeStateStatus?: string | null; assignees?: { nodes?: { login: string }[] };
  commits?: { totalCount: number; nodes?: { commit?: { authors?: { nodes?: { email?: string | null; name?: string | null; user?: { login: string } | null }[] } } }[] };
};

export async function prInfo(q: Querier, repo: string, n: number): Promise<PrInfo | null> {
  const d = await q.query(PR_INFO_QUERY, { owner: ownerOf(repo), name: repo, n }) as { repository?: { pullRequest?: InfoNode | null } };
  const p = d.repository?.pullRequest;
  if (!p) return null;
  const who = new Set<string>();
  for (const c of p.commits?.nodes ?? [])
    for (const a of c.commit?.authors?.nodes ?? []) who.add(a.user?.login ? `@${a.user.login}` : (a.email || a.name || "?").toLowerCase());
  return {
    id: p.id, head: p.headRefOid, state: p.state, assignees: (p.assignees?.nodes ?? []).map((a) => a.login),
    authors: who.size, commits: p.commits?.totalCount ?? 0, baseRef: p.baseRefName, mergeState: p.mergeStateStatus ?? null,
  };
}

/** Squash keeps one author; a PR with commits by several (or more commits than we can read) is merged as is. */
export const methodOf = (info: PrInfo): "squash" | "merge" => (info.authors > 1 || info.commits > 100 ? "merge" : "squash");


/**
 * CI of a PR whose checks were just read, by the core's rule (ciAt): without the repo's optional checks and the failing checks that are no
 * new failures against the red default branch (a batch PR's: main at its `base` too; never a red-main PR's `targets`), and pending while
 * runs we approved are unfinished. `unread`: a log that reading needs is not read yet.
 */
export async function ciNow(db: Db, repo: string, ch: PrChecks, base?: string, targets?: readonly FailingTest[] | null): Promise<{ ci: CiState; unread: boolean }> {
  const [allowed, runs] = await db.together(() => Promise.all([allowedFailures(db, repo, { number: ch.number, head: ch.head_oid, base, targets }, ch.checks), loadRunApprovals(db, [{ repo, number: ch.number }])]));
  const ci = ciAt(ch, ch.head_oid, { optional: allowed.optional, excused: allowed.excused, approvedRuns: runs.get(`${repo}#${ch.number}@${ch.head_oid}`)?.approved.length ?? 0 });
  return { ci, unread: ci === "failure" && allowed.unread };
}

// ---- the step ----------------------------------------------------------------

/**
 * Merges the source's direct picks, one at a time; any error that isn't a refusal stops the run. Each merge is preceded by a fresh read
 * of the PR: one no longer mergeable at the same head with green checks is refused and the others go on; one found behind a default
 * branch that requires up-to-date branches, or whose CI the default branch outran, is refused as behind or stale.
 */
export async function mergeDirect(db: Db, source: MergeSource, params: MergeParams, log: (line: string) => void = console.log, deps?: MergeDeps): Promise<MergeSummary> {
  const { repo } = params;
  const w: Writer = { db, login: ACTOR };
  const dryRun = params.dryRun ?? true;
  if (params.limit !== undefined && !(Number.isInteger(params.limit) && params.limit >= 0)) throw new Error("limit must be a whole number ≥ 0");
  const at = () => (deps?.now() ?? new Date()).toISOString();
  const runId = `merge-${repo}-${at().replace(/[-:]/g, "").slice(0, 15)}`;
  const d = deps ?? defaultDeps();
  const by = params.by ?? CLI_BY;
  const report = params.report ?? (() => {});
  const key = (e: MergePick) => ({ repo, number: e.number });
  let picks = (await source.direct()).filter((e) => !params.only || params.only(e));
  if (params.limit !== undefined) picks = picks.slice(0, params.limit);
  const summary: MergeSummary = { runId, repo, dryRun, attempted: [], merged: [], refused: [], freshnessUnknown: [] };

  if (dryRun) {
    summary.attempted = picks.map((e) => refOf(key(e)));
    for (const e of picks) log(`  would merge ${refOf(key(e))} at ${short(e.head)} (${e.path === "rule" ? "by the rule" : "approved by a person"})`);
    log(`merge ${repo}: dry run, nothing called or written`);
    return summary;
  }

  // What GitHub reported for the PR being tried, once known; a refusal records it so the autopilot retries only when it changes.
  let seen: { ci: string; mergeable: string } | null = null;
  const attempt = (e: MergePick, method: string | null, outcome: "merged" | "refused", reason: string | null): AttemptInput => ({
    repo, number: e.number, head: e.head, runId, at: at(), path: e.path, method, outcome, reason,
    ci: seen?.ci ?? e.ci, mergeable: seen?.mergeable ?? e.mergeable,
    ...(outcome === "merged" ? { note: `${method ?? "merge"} at ${short(e.head)}${e.path === "rule" ? "" : ", approved by a person"}` } : {}),
  });
  /**
   * How a refusal ends. `canClear`: the reason can go away by itself, on the event that changes it; otherwise only a person can satisfy
   * it. `retryMin`: no event on the item would clear it, so the merge is tried again after that many minutes. `stale`: the PR's CI does
   * not hold on the default branch as it is, so it goes to the next batch at once. `main`: a CI refusal, judged against the default
   * branch as mainMark() reads it; it holds while that reads the same (src/item/facts.ts) and the item waits for the branch's CI event.
   * `required`: with `main`, the checks GitHub's branch protection requires that fail only where the default branch fails.
   */
  type Ends = { canClear?: boolean; missingToken?: boolean; retryMin?: number; stale?: boolean; main?: string; required?: string[] };
  const eventOf = (e: MergePick, reason: string, o: Ends): MergeEvent => ({
    kind: "refused", item: key(e), head: e.head, reason, canClear: o.canClear ?? true, ...(o.missingToken ? { missingToken: true } : {}),
    ...(o.retryMin !== undefined ? { retryAt: new Date(d.now().getTime() + o.retryMin * 60_000).toISOString() } : {}), ...(o.stale ? { stale: true as const } : {}),
    ...(o.main !== undefined ? { main: o.main } : {}), ...(o.required?.length ? { required: o.required } : {}),
  });
  const refuse = async (e: MergePick, method: string | null, reason: string, o: Ends = {}) => {
    // A refusal for `action_required` also marks the head for a read of its workflow runs.
    await recordAttempts(db, [attempt(e, method, "refused", reason)]);
    summary.refused.push({ ref: refOf(key(e)), reason });
    await report(eventOf(e, reason, o));
    log(`  ${refOf(key(e))}: refused: ${reason}`);
  };
  /**
   * Not merged now and nothing recorded. A source that is told reads it as a refusal, so no queued PR is left without an event: its
   * wait names the reason and ends on the next change to it, or at its retry time.
   */
  const notNow = async (e: MergePick, why: string, o: Ends = {}) => {
    await report(eventOf(e, why, o));
    log(`  ${refOf(key(e))}: ${why}`);
  };
  /**
   * How the merge command's own refusal `why` at the PR's head ends (`seen`: what GitHub reported before the call). A rule only a person
   * can satisfy: a person. The PR's own state: its next change. From GitHub or the network: tried again after a backoff that grows with
   * each such refusal in a row at the head. A reason that says nothing yet is not proven to be a person's rule: tried again on its own
   * series while it repeats with CI and mergeability as they were, then a `github` wait on the refusal that any change to the PR ends.
   * Checks GitHub requires that fail only where the default branch fails (excused) block the merge until they pass there: the refusal
   * is judged against the default branch, as a CI refusal, and ends on its CI event.
   */
  const commandEnds = async (e: MergePick, why: string, required: string[] | null, reason: string, targets: readonly FailingTest[] | null): Promise<Ends> => {
    if (PERSON_REFUSAL.test(why)) return { canClear: false };
    if (STATE_REFUSAL.test(why)) {
      if (!required) return {};
      const { excused } = await allowedFailures(db, repo, { number: e.number, head: e.head, targets });
      return required.every((n) => excused.includes(n)) ? { main: mainMark((await loadLatestMainHeads(db, [repo])).get(repo)), required } : {};
    }
    const before = (await listMerges(db, { refs: [{ repo, number: e.number }], limit: Math.max(TRANSIENT_BACKOFF_MIN.length, UNCLEAR_BACKOFF_MIN.length) })).filter((m) => m.head === e.head);
    const inRow = (same: (m: (typeof before)[number]) => boolean): number => {
      const i = before.findIndex((m) => !same(m));
      return i === -1 ? before.length : i;
    };
    if (TRANSIENT_REFUSAL.test(why)) {
      const n = inRow((m) => m.outcome === "refused" && TRANSIENT_REFUSAL.test(m.reason ?? ""));
      return { retryMin: TRANSIENT_BACKOFF_MIN[Math.min(n, TRANSIENT_BACKOFF_MIN.length - 1)] };
    }
    const n = inRow((m) => m.outcome === "refused" && m.reason === reason && m.ci === (seen?.ci ?? e.ci) && m.mergeable === (seen?.mergeable ?? e.mergeable));
    return n < UNCLEAR_BACKOFF_MIN.length ? { retryMin: UNCLEAR_BACKOFF_MIN[n] } : {};
  };

  for (const e of picks) {
    // Asked again now: a repo switch turned off or an approval that ended since the source listed the PR leaves it alone.
    const may = (await source.verdicts([{ number: e.number, head: e.head }])).get(e.number);
    // Its row changed since the queue was read, and the reducer has planned it again; the refusal only stands for a minute.
    if (!may?.ok) { await notNow(e, `not merged: ${may?.why ?? "not in the queue"}`, { retryMin: SOON_RETRY_MIN }); continue; }
    // A merge a person approved is made as that person, with their token, in a repo on the app's identity.
    let lane: Lane | null = null;
    if (may.as !== "app") {
      const approver = may.as.slice("user:".length);
      const lr = await laneForOperator(db, d.lane, approver, [repo]);
      if (lr && !("lane" in lr)) {
        if (!("transient" in lr)) {
          await source.laneState?.(e, approver, lr.state, lr.reason);
          await notNow(e, `waiting: ${lr.reason}`, { canClear: false, missingToken: lr.state === "waiting-token" });
        } else await notNow(e, `not merged yet: ${lr.transient}`, { retryMin: SOON_RETRY_MIN });
        continue;
      }
      if (lr) { lane = lr.lane; await source.laneState?.(e, approver, "pending", null); }
    }
    summary.attempted.push(refOf(key(e)));
    seen = null;
    const [ch] = await refreshChecks(db, d.querier, repo, [e.number]);
    // GitHub often has no mergeable state yet right after a merge: the PR is left for the next round without a refusal on record.
    // The stored state keeps the known one, so no read of the PR reports the change: it is tried again shortly.
    if (summary.merged.length && ch?.state === "OPEN" && ch.mergeable === "UNKNOWN") { summary.attempted.pop(); await notNow(e, "GitHub has not computed its mergeable state yet after a merge", { retryMin: SOON_RETRY_MIN }); continue; }
    if (!ch) { await refuse(e, null, "GitHub returned no such PR"); continue; }
    const targets = source.redMain?.(e.number) ?? null;
    const { ci, unread } = await ciNow(db, repo, ch, undefined, targets);
    seen = { ci, mergeable: ch.mergeable ?? "UNKNOWN" };
    if (ch.state !== "OPEN") { await refuse(e, null, `no longer open on GitHub (${ch.state.toLowerCase()})`); continue; }
    if (ch.head_oid !== e.head) { await refuse(e, null, `head moved from ${short(e.head)} to ${short(ch.head_oid)} since the review`); continue; }
    // Not a refusal: the PR goes on once it is marked ready for review.
    if (ch.is_draft) { await notNow(e, "a draft; not merged until it is marked ready for review"); continue; }
    const own = await source.atMerge?.(e);
    if (own) { await refuse(e, null, own); continue; }
    if (unread) { await notNow(e, "a failing check's log is not read yet", { retryMin: SOON_RETRY_MIN }); continue; }
    const ciOk = ciAllows(ci, { noCi: ci === "none" && (await repoHasNoCi(db, repo)) });
    if (!ciOk || ch.mergeable !== "MERGEABLE") {
      // The PR's checks were just stored, so their next change sends an event that clears the refusal. Whether failing checks are
      // excused also turns on the default branch: a CI refusal holds only while its head and state are the ones read here.
      const main = ciOk ? undefined : mainMark((await loadLatestMainHeads(db, [repo])).get(repo));
      await refuse(e, null, `not ready at merge time: CI ${ci}, mergeable ${(ch.mergeable ?? "unknown").toLowerCase()}`, main === undefined ? {} : { main });
      continue;
    }
    const info = await prInfo(d.querier, repo, e.number);
    if (!info) { await refuse(e, null, "GitHub returned no such PR"); continue; }
    if (info.head !== e.head) { await refuse(e, null, `head moved from ${short(e.head)} to ${short(info.head)} since the review`); continue; }
    const baseWhy = await baseRefusal(db, repo, info.baseRef);
    // A retargeted PR is not a refusal either: the mirror takes the live base. A review that read another one is stale then and made again;
    // off the default branch the PR waits for a person.
    if (baseWhy) { await recordLiveBase(db, repo, e.number, e.head, info.baseRef); await notNow(e, `${baseWhy}; not merged`, { canClear: false }); continue; }
    const upToDate = info.mergeState === "BEHIND" || summary.merged.length ? await (d.upToDate ?? requiresUpToDate)(repo, info.baseRef) : null;
    // Where the branch must be up to date, a merge of this run left the others behind, though GitHub may not report it yet: the next round reads them again.
    // It is behind now, whatever GitHub reports yet: the next batch, built on the default branch as it is, takes it.
    if (summary.merged.length && upToDate === true) { summary.attempted.pop(); await notNow(e, `${BEHIND_REFUSAL}: a merge of this pass just moved it`, { stale: true }); continue; }
    // GitHub reports BEHIND where the branch must be up to date: the next batch takes it.
    if (info.mergeState === "BEHIND" && upToDate !== false) { await refuse(e, null, BEHIND_REFUSAL, { stale: true }); continue; }
    // CI that ran on an older default branch, which changed since in what the PR touches, is not trusted: the refusal plans the update of
    // the branch as for BEHIND. A PR the source lets merge on it anyway (it may merge only on its own and cannot be updated) is not read.
    if (d.freshness && !e.staleOk) {
      const fr = await d.freshness(repo, e.number, e.head, info.baseRef, summary.merged.length);
      // Each read is recorded, so a repo where the rule cannot be read shows (src/health-checks.ts freshnessCheck).
      const result = "unknown" in fr ? "unknown" : fr.fresh ? "fresh" : "stale";
      const reason = "unknown" in fr ? fr.unknown : fr.fresh ? undefined : fr.why;
      await addAudit(db, [{ login: ACTOR, action: "merge-freshness", target: refOf(key(e)), details: { run: runId, head: e.head, result, ...(reason ? { reason } : {}) } }]);
      if ("unknown" in fr) {
        summary.freshnessUnknown.push(refOf(key(e)));
        log(`  ${refOf(key(e))}: whether its CI still holds on ${info.baseRef} could not be read (${fr.unknown}); merged on its CI as it is`);
      } else if (!fr.fresh) { await refuse(e, null, `${STALE_CI_REFUSAL}: ${fr.why}`, { stale: true }); continue; }
    }
    // The same read checks for a maintainer's changes-requested review, whatever merge command runs next.
    const gate = await liveGateChecked(d.querier, repo, e.number, log);
    if (gate === null) { await notNow(e, "its reviews could not be read from GitHub", { retryMin: SOON_RETRY_MIN }); continue; }
    if (gate.blocked) { await notNow(e, `${gate.blocked}; not merged`); continue; }
    const ag = await guardRepo(db, repo, "merge", by, undefined, { members: [may] });
    if ("refused" in ag) log(`  ${refOf(key(e))}: not assigned: ${ag.refused}`);
    else await claimForWork(w, ag, d.querier, repo, e.number, "pr", () => pipelineMe(log), { run: runId }, log);
    const method = methodOf(info);
    const g = await source.grant({ number: e.number, head: e.head }, liveOf(db, d.querier));
    if ("refused" in g) {
      // Not recorded as a merge attempt: the PR is tried again once the reason is gone.
      summary.refused.push({ ref: refOf(key(e)), reason: g.refused });
      await notNow(e, `not merged: ${g.refused}`, { retryMin: SOON_RETRY_MIN });
      continue;
    }
    // The day's merge limit, held for this call and given back once it ended (src/merge/day-limit.ts): passes of other repos merge
    // meanwhile. With no room the PR is tried again shortly; once the day's merges reach the limit, next() pauses it until the day ends.
    if (!(await holdMergeRoom(db, 1, d.now()))) { summary.attempted.pop(); await notNow(e, "the daily merge limit has no room left now", { retryMin: SOON_RETRY_MIN }); continue; }
    try {
      // Applied before the call: while it runs the item is working on it, and a lost call can be told from a live one (I2).
      if (params.call) await report({ kind: "merge-started", item: key(e), head: e.head, call: params.call });
      // The merge's own audit row is written by mergeViaCommand.
      const r = await mergeViaCommand(w, d.run, d.mergeCommand, g, { method, extra: await allowFailedArgs(db, repo, d.mergeCommand, { number: e.number, head: e.head, targets }) }, { run: runId, head: e.head, path: e.path }, undefined, lane?.env);
      if (r.code !== 0) {
        const why = oneLine(r.stderr) || oneLine(r.stdout) || `exit code ${r.code}`;
        const denied = lane ? authFailure(new Error(why)) : null;
        if (denied) {
          // The approver's token may not merge (or GitHub answered with a transient error): no refusal is recorded, so the PR stays queued.
          if (denied !== "transient" && lane) {
            const reason = denied === "waiting-token" ? SIGN_IN_REASON : noWriteReason(repo);
            await source.laneState?.(e, lane.login, denied, reason);
            await notNow(e, `waiting: ${why}`, { canClear: false, missingToken: denied === "waiting-token" });
          } else await notNow(e, `not merged yet: ${why}`, { retryMin: SOON_RETRY_MIN });
          summary.attempted.pop();
          continue;
        }
        if (why.includes(DRAFT_REFUSAL)) { await notNow(e, "turned into a draft; not merged"); continue; }
        // The merge state read before the merge may have been stale (the default branch had just moved): read again, a refusal that only
        // reports that state is recorded as such and asks nobody.
        const now = await prInfo(d.querier, repo, e.number).catch(() => null);
        if (now && now.head !== e.head) { await refuse(e, method, `head moved from ${short(e.head)} to ${short(now.head)} since the review`); continue; }
        if (now?.mergeState === "BEHIND" || UP_TO_DATE_REFUSAL.test(why)) {
          if ((upToDate ?? await (d.upToDate ?? requiresUpToDate)(repo, info.baseRef)) !== false) { await refuse(e, method, BEHIND_REFUSAL, { stale: true }); continue; }
        }
        const reason = `${d.mergeCommand}: ${why}${await commandNote(db, repo, d.mergeCommand, { number: e.number, head: e.head, targets })}`;
        await refuse(e, method, reason, await commandEnds(e, why, requiredOf(r.stdout), reason, targets));
        continue;
      }
      // The attempt row, the mirror's merged state and the `merged` stage row are written together. The merge already happened on
      // GitHub, so a failed write is tried once more before the error stops the run (a lost row would repeat the merge command, which `--head` guards).
      const landed = attempt(e, method, "merged", null);
      await recordAttempts(db, [landed]).catch(async (err) => {
        log(`  ${refOf(key(e))}: merged, but recording it failed (${oneLine(String((err as Error).message ?? err))}); trying again`);
        await recordAttempts(db, [landed]);
      });
      if (lane) await source.laneState?.(e, lane.login, "done", null);
      await jobItem(db, repo, e.number, `merged by ${method} at ${short(e.head)}`, log);
      summary.merged.push(refOf(key(e)));
      await report({ kind: "merged", item: key(e), head: e.head, sha: MERGED_SHA.exec(r.stdout)?.[1] ?? "", by: may.as === "app" ? null : may.as.slice("user:".length) });
      params.onMerged?.(summary.merged.length);
      log(`  ${refOf(key(e))}: merged (${method})`);
    } finally {
      freeMergeRoom(1);
    }
  }
  log(`merge ${repo}: ${summary.merged.length} merged, ${summary.refused.length} refused; run ${runId}`);
  return summary;
}

/** The merge commit the built-in merge command prints once the PR merged. */
export const MERGED_SHA = /\bMERGED ([0-9a-f]{7,40})\b/;
