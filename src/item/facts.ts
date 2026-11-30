// Facts (design 2.1, 2.7): everything next() reads, loaded from the mirror, checks, merges, own_pushes, tasks and
// questions. Reads only kept tables and the core's own, through the data modules: one wave of reads per kind of fact for
// many items. The pure parts (accepted heads, the CI summary, review cover, pauses, pods) are exported; runner routes are
// in src/runner/core-route.ts. T1.4.
import { MERGE_LIMIT_DEFAULTS } from "../merge/day-limit.ts";
import { stuckHeads } from "../merge/mergeable.ts";
import type { Db } from "../db/index.ts";
import {
  AUTO_RULE, BUILD_CHECK_NAME, itemId, refs, runsAs, type BuildCheck, type CiFacts, type CiState, type EventLine, type FailingTest, type Facts, type IssueFacts, type ItemKey, type ItemRow,
  type Landing, type LinkFacts, type WaitLink, type LiveTasks, type MergeFacts, type Pause, type PodFacts, type PrFacts, type RepinFacts, type ReviewFacts, type RunnerFacts, type CloseRefused, type PacedEffect, type Wait,
} from "./contract.ts";
import { HARNESS_KINDS, HEALTH_LAYERS, TASK_KINDS, type HealthLayer, type Task, type TaskKind, type TaskSpec } from "../task/contract.ts";
import type { EffectRow } from "../effects/contract.ts";
import { retired } from "../data/effects/index.ts";
import { pacedResultOf } from "../effects/paced.ts";
import { ciMedianMsOf, effectsOf, eventApplied, eventLines, loadItemRows, openQuestion } from "../data/item/index.ts";
import { liveRuns, liveSessions, liveTasksMany, loadTask, tasksOf, triesAt } from "../data/task/index.ts";
import { loadChecks, loadCommentStats, loadCommits, loadFiles, loadItemReads, loadItems, loadLatestMainHeads, loadMainCi, loadPrMirror, loadRepos } from "../data/mirror/index.ts";
import type { MainHeadSummary } from "../data/mirror/types.ts";
import { loadMadePushes, loadStageLimits, loadTrackedRepos, loadTrips, OUTSIDE_SURGE_KEY, readConfig } from "../data/control/index.ts";
import { endsMergeBreaker, mergeBreakerEnds, mergeBreakerKey, type BreakerEnds } from "./merge-breaker.ts";
import { ACTIVE_BATCH, BLOCKED_BY_REVIEW, CLOSED_BY_PERSON, countMerges, loadBatches, loadBatchMembership, loadFailedBatches, loadMainFailures, loadReleasedHeads, loadRunApprovals, RUNS_DENIED, type CheckFailures, type RunApproval } from "../data/merge/index.ts";
import { loadPermissions, loadUserTokenStatus, permKey } from "../data/access/index.ts";
import { BUILD_CHECK_STEP, loadEnvs, loadStepTasks, loadWorkspaces, POD_STATES, type EnvRecord, type TaskRecord, type WorkspaceStateName } from "../data/build/index.ts";
import { readBuildTest, readKnownBuild, type BuildTestRead, type KnownBuildRead } from "../task/build-check.ts";
import type { MadePush } from "../data/control/types.ts";
import { envSettings, sessionEnvProblem } from "../build/envs.ts";
import { isOutsideAuthor, loadInsiders } from "../data/intake/index.ts";
import { optionalChecksOf } from "../optional-checks.ts";
import { repoHasNoCi, reposWithNoCi } from "../merge/no-ci.ts";
import { gitFreshness, type FreshnessRead } from "../merge/fresh.ts";
import { mainMark } from "../merge/ci-state.ts";
import { exec, fixupDir, Git } from "../github/git.ts";
import { SHARED_NAME } from "../sandbox/command.ts";
import { readTested, type TestedRead } from "../task/kinds/ci-fix.ts";
import { sensitiveReader, type SensitiveRead } from "../core/sensitive-read.ts";
import { mergeCallLive } from "../merge/adapter.ts";
import { roundOwnDiffs, type OwnDiffReader } from "../task/review/own-diffs.ts";
import { headReadKey, knownHeadRead, noNewFailures, readHead, type HeadRead } from "../mainci/no-new.ts";
import { infraOnly, unrelatedTests } from "../task/ci-triage.ts";
import type { Reading } from "../task/ci-logs.ts";
import { mainNow, redMainHead, redMainIntentKey, redMainState, type RedMainState } from "./red-main.ts";
import { AUTOREPIN_TRIGGER, implementedCloseKey } from "./next.ts";
import type { RepinTarget } from "../task/kinds/repin-manifest.ts";
import { repinPin, type RepinPin } from "../task/kinds/autorepin.ts";
import { findCycle, linkIgnored, loadLinks, loadPrDeps, loadRepoDeps, loadWaitGraph, type ItemLink, type WaitEdge } from "../data/deps/index.ts";
import { depsReadState, readsDeps, slugsOf, touchesManifests } from "../deps/policy.ts";
import { layerHealthy } from "../effects/infra.ts";
import { loadCoreHealth } from "../runner/core-health.ts";
import { loadRouteView, ownRunner, runnerRoute } from "../runner/core-route.ts";
import { loadQuiet } from "../data/security/index.ts";
import { ownerOf } from "../owners.ts";
import { isFork } from "../github/pushable.ts";
import { githubIdentity } from "../github/identity.ts";
import { loadLanding, type LandingRefusal, type Resolution } from "../data/landing/index.ts";
import type { StoredCheck } from "../github/pr-checks.ts";

// ---- seams ------------------------------------------------------------------------------------------------------------------

/**
 * What the loader reads outside the database: the freshness rule (git) and the layers' health checks. Absent ones are the
 * real ones; the simulator and tests pass fakes.
 */
export type FactsDeps = {
  freshness: FreshnessRead;
  /** A layer's health check; `harness` reads AutoCraft's own faults from the database (src/runner/core-health.ts), in every process. */
  layerHealthy: (layer: HealthLayer, db: Db) => Promise<boolean>;
  /** The PR's own diffs at two heads, for the workflow files of commits a person has not seen. */
  ownDiffs: OwnDiffReader;
  /** Reads a PR head's failed check logs (the no-new-failures rule turns failing checks into tests with it). */
  readHead: HeadRead;
  /** Which default-branch commits the tree CI tested at a PR head holds (git and GitHub; `fromDefault`). */
  tested: TestedHolds;
  /**
   * Readings of autorepin pins GitHub gave outside the reducer's transaction (`readPins`), by upstream id: why it still waits,
   * or null once it can run. An autorepin with none keeps the reading its wait holds.
   */
  pins: ReadonlyMap<string, string | null>;
  /** The sensitive-content reasons of a PR head from GitHub (`prefetchSensitive` calls it, outside any transaction). */
  sensitive: SensitiveRead;
  /** Whether a PR head in a repo with no CI has the build AutoCraft runs, from GitHub (outside any transaction). */
  knownBuild: KnownBuildRead;
  /**
   * Called for each freshness answer the merge rule wanted inside a transaction and the cache did not hold: the reducer
   * reads it after the commit (`fetchFreshness`) and re-checks the item once it lands.
   */
  freshMissed?: (want: FreshWant) => void;
  /** The answers the reducer read before this step's transaction (`prefetchFreshness`); only uncached ones are read from here. */
  freshRead?: readonly FreshWant[];
  /** The PR head logs the reducer read before this step's transaction (`prefetchReads`), by `headReadKey`. */
  headRead?: ReadonlyMap<string, Reading>;
  /**
   * Set by the reducer: inside a transaction the loader reads no GitHub or git (a head's failed logs, the diffs of unseen
   * commits) it does not hold already. It answers as for a read not yet made and hands the read here, by key, to run after
   * the commit; the item is then reduced again. Unset, the loader reads in place.
   */
  readLater?: (key: string, read: () => Promise<unknown>) => void;
};

/**
 * A freshness answer the merge rule reads: PR `item` at `head` against `branch` at the mirrored default head `mainHead`, or
 * null when the repo has none mirrored. Such an answer is not cached, since the default branch may move under it: `fresh`
 * carries it, read outside the transaction, to the one step that reads it.
 */
export type FreshWant = { item: ItemKey; head: string; branch: string; mainHead: string | null; fresh?: boolean };

let realFreshness: FreshnessRead | null = null;
let realSensitive: SensitiveRead | null = null;
let realTested: TestedHolds | null = null;
let installed: Partial<FactsDeps> = {};
const realLayerHealthy = (layer: HealthLayer, db: Db): Promise<boolean> => layerHealthy(layer, db);
const realDeps = (): FactsDeps => ({ freshness: (realFreshness ??= gitFreshness()), layerHealthy: realLayerHealthy, ownDiffs: roundOwnDiffs, readHead, tested: (realTested ??= gitTested()), pins: new Map(), sensitive: (realSensitive ??= sensitiveReader()), knownBuild: readKnownBuild, ...installed });

/**
 * Replaces seams for every load in this process, also those the reducer makes for an emitted event (which passes no deps):
 * the simulator's git-free freshness. `{}` restores the real ones.
 */
export function installFactsDeps(d: Partial<FactsDeps>): void {
  installed = d;
}

/** Whether the workflow files changed between two heads, by `<repo>#<n>@<from>@<to>`: both are commits, so the answer holds. */
const workflowCache = new Map<string, boolean>();

/**
 * Freshness answers by `<repo>#<n>@<head>@<default head>`: the rule reads git, and its answer holds while both heads stay.
 * Git and the network never run inside a transaction: the reducer fills this before its transaction (`prefetchFreshness`)
 * and after it (`fetchFreshness`), and the loader reads only this inside one.
 */
const freshCache = new Map<string, boolean>();
const FRESH_CACHE_MAX = 5_000;
const freshKey = (w: FreshWant): string => `${keyOf(w.item)}@${w.head}@${w.mainHead ?? ""}`;

/**
 * Reads one answer from git, into the cache when the default head is mirrored; unknown when it could not be read. Call it
 * outside any transaction.
 */
async function readFresh(read: FreshnessRead, w: FreshWant): Promise<boolean | "unknown"> {
  const r = await read(w.item.repo, w.item.number, w.head, w.branch, 0);
  if ("unknown" in r) return "unknown";
  if (w.mainHead) {
    if (freshCache.size >= FRESH_CACHE_MAX) { const oldest = freshCache.keys().next().value; if (oldest !== undefined) freshCache.delete(oldest); }
    freshCache.set(freshKey(w), r.fresh);
  }
  return r.fresh;
}

/**
 * Reads freshness into the cache for a PR the merge rule may read it for, before the reducer's transaction: an open-goal
 * merge, or `mayMerge` when the step itself can set that goal (a command, an answer, the automatic rule, the migration).
 * Returns the answers it tried, landed or not, so the step does not read a failing one twice.
 */
export async function prefetchFreshness(db: Db, item: ItemKey, o: { mayMerge?: boolean; deps?: Partial<FactsDeps> } = {}): Promise<FreshWant[]> {
  const [rows, prs, repos, mains] = await db.together(() => Promise.all([
    loadItemRows(db, [item]), loadPrMirror(db, [item]), loadRepos(db, { names: [item.repo] }), loadLatestMainHeads(db, [item.repo]),
  ]));
  const row = rows.get(keyOf(item));
  if (!o.mayMerge && row?.goal !== "merge") return [];
  if (row && row.kind !== "pr") return [];
  const head = prs.get(keyOf(item))?.item.head_oid, branch = repos.get(item.repo)?.default_branch, mainHead = mains.get(item.repo)?.head_sha ?? null;
  if (!head || !branch) return [];
  const w: FreshWant = { item, head, branch, mainHead };
  if (mainHead && freshCache.has(freshKey(w))) return [w];
  const fresh = await readFresh({ ...realDeps(), ...o.deps }.freshness, w);
  return [fresh === "unknown" || mainHead ? w : { ...w, fresh }];
}

/**
 * Sensitive-content reasons by `<repo>#<n>@<head>`: a head's diff does not change, so its reasons hold. GitHub is never read
 * inside a transaction: `prefetchSensitive` fills this before the reducer's, and the loader reads only this.
 */
const sensitiveCache = new Map<string, string[]>();
const SENSITIVE_CACHE_MAX = 5_000;
const sensitiveKey = (item: ItemKey, head: string): string => `${keyOf(item)}@${head}`;

/**
 * Whether a head has the build AutoCraft runs, by `<repo>@<head>`: a commit's tree does not change, so the answer holds. GitHub is
 * never read inside a transaction: `prefetchReads` fills this before the reducer's, and a step that still misses it hands the read
 * to `readLater`.
 */
const knownBuildCache = new Map<string, boolean>();
const KNOWN_BUILD_CACHE_MAX = 5_000;

async function readKnownBuildInto(read: KnownBuildRead, repo: string, head: string): Promise<boolean | null> {
  const key = `${repo}@${head}`;
  const hit = knownBuildCache.get(key);
  if (hit !== undefined) return hit;
  const r = await read(repo, head).catch(() => null);
  if (r === null) return null;
  if (knownBuildCache.size >= KNOWN_BUILD_CACHE_MAX) { const oldest = knownBuildCache.keys().next().value; if (oldest !== undefined) knownBuildCache.delete(oldest); }
  knownBuildCache.set(key, r);
  return r;
}

/** A goal-merge PR whose only approval is the automatic rule's: the merge rule's content limits hold at every head. */
const ruleApprovedMerge = (row: ItemRow): boolean => row.kind === "pr" && row.goal === "merge" && row.approved?.login === AUTO_RULE;

/**
 * Reads the sensitive-content reasons of a PR's head into the loader's cache, before the reducer's transaction: for a
 * rule-approved merge, or `ruleMayApprove` when the step itself is the rule taking the PR up. A failed read leaves the head
 * unread, and the next step reads again.
 */
export async function prefetchSensitive(db: Db, item: ItemKey, o: { ruleMayApprove?: boolean; deps?: Partial<FactsDeps> } = {}): Promise<void> {
  const [rows, prs] = await db.together(() => Promise.all([loadItemRows(db, [item]), loadPrMirror(db, [item])]));
  const row = rows.get(keyOf(item));
  if (row ? !(ruleApprovedMerge(row) || (o.ruleMayApprove && row.kind === "pr")) : !o.ruleMayApprove) return;
  const pr = prs.get(keyOf(item))?.item;
  const head = pr?.head_oid;
  if (!head || pr.state !== "OPEN" || sensitiveCache.has(sensitiveKey(item, head))) return;
  const reasons = await ({ ...realDeps(), ...o.deps }.sensitive)(item.repo, item.number, head).catch(() => null);
  if (!reasons) return;
  if (sensitiveCache.size >= SENSITIVE_CACHE_MAX) { const oldest = sensitiveCache.keys().next().value; if (oldest !== undefined) sensitiveCache.delete(oldest); }
  sensitiveCache.set(sensitiveKey(item, head), reasons);
}

/**
 * The GitHub and git reads the loader makes for an open PR, before the reducer's transaction, so none runs under its locks:
 * the failed logs of a red head (the no-new-failures reading); while fork runs wait for approval at an accepted head,
 * whether commits a person has not seen change workflow files; and for a merge's red head whose failures an earlier
 * default-branch head holds, whether CI tested that head (`fromDefault`). Failures, diffs and containment land in the
 * loader's caches; every head reading is returned, by `headReadKey`, for the step's loader (`FactsDeps.headRead`).
 */
export async function prefetchReads(db: Db, item: ItemKey, o: { deps?: Partial<FactsDeps> } = {}): Promise<Map<string, Reading>> {
  const out = new Map<string, Reading>();
  if (db.inTransaction()) return out;
  const deps: FactsDeps = { ...realDeps(), ...o.deps };
  const key = keyOf(item);
  const [rows, prs, approvals, repos] = await db.together(() => Promise.all([
    loadItemRows(db, [item]), loadPrMirror(db, [item]), loadRunApprovals(db, [item]), loadRepos(db, { names: [item.repo] }),
  ]));
  const row = rows.get(key), pr = prs.get(key)?.item, head = pr?.head_oid;
  if (row?.kind !== "pr" || !pr || !head || pr.state !== "OPEN") return out;
  const readHead: HeadRead = async (d, repo, h) => {
    const r = await deps.readHead(d, repo, h);
    out.set(headReadKey(repo, h), r);
    return r;
  };
  const ci = await ciFacts(db, item, head, null, { readHead });
  // Whether a head in a repo with no CI has the build AutoCraft runs as its check (GitHub).
  if (row.goal === "merge" && ci.total === 0 && (await repoHasNoCi(db, item.repo))) await readKnownBuildInto(deps.knownBuild, item.repo, head);
  // What the tree CI tested holds (git, GitHub), for the update of a red head whose failures the default branch brought in.
  if (row.goal === "merge" && !row.redMain && ci.state === "red" && ci.noNewFailures === false) {
    const current = (await loadLatestMainHeads(db, [item.repo])).get(item.repo)?.head_sha ?? null;
    await fromDefault(db, loadCache(db), item, head, ci.failing, current, Date.now(), { readHead, tested: deps.tested });
  }
  if (forkRuns(approvals.get(headOf(item.repo, item.number, head)), head).awaiting) {
    const [made, tasks, reads] = await db.together(() => Promise.all([loadMadePushes(db, [item]), tasksOf(db, item, { limit: 500 }), loadItemReads(db, [item])]));
    const edges = ownEdges(made.get(key) ?? [], tasks);
    if (acceptedBy(edges, row.acceptedHead, head, reads.get(key) ?? null)) {
      await workflowsSinceSeen(deps.ownDiffs, { row, head, baseRef: pr.base_ref ?? repos.get(item.repo)?.default_branch ?? "", edges, tasks });
    }
  }
  return out;
}

/**
 * Reads the answers a transaction missed (`FactsDeps.freshMissed`), outside it, leaving out those in `tried`. Whether any
 * landed: the item is then reduced again to read it. One without a mirrored default head is not read here, since only the
 * step that reads it may use it: it counts as landed, and the re-check reads it before its own transaction.
 */
export async function fetchFreshness(wants: readonly FreshWant[], tried: readonly FreshWant[] = [], deps?: Partial<FactsDeps>): Promise<boolean> {
  const read = { ...realDeps(), ...deps }.freshness;
  const skip = new Set(tried.map(freshKey));
  let landed = false;
  for (const w of new Map(wants.map((x) => [freshKey(x), x])).values()) {
    if (skip.has(freshKey(w)) || freshCache.has(freshKey(w))) continue;
    if (!w.mainHead || (await readFresh(read, w)) !== "unknown") landed = true;
  }
  return landed;
}

// ---- pure: accepted heads ---------------------------------------------------------------------------------------------------

/** A push AutoCraft made: the head it was made on, its commit and, when known, when it was done on GitHub. */
export type OwnEdge = { from: string; to: string; landedAt?: string | null };

/**
 * Whether `head` is `base` or is reached from it through AutoCraft's own pushes alone (I8). A head whose chain passes a
 * commit nobody recorded as ours has someone else's commits under it. No accepted head: nothing is accepted.
 */
export function reachedByOwn(edges: readonly OwnEdge[], base: string | null, head: string): boolean {
  if (base === null) return false;
  const reached = new Set([head]);
  for (const h of reached) {
    if (h === base) return true;
    for (const e of edges) if (e.to === h && e.from !== h) reached.add(e.from);
  }
  return false;
}

/**
 * The mirror's head lies under the accepted head through our own pushes alone. The reducer moves the accepted head to the
 * pushed commit when the push ends, so until the mirror reads the PR again its head is the one we pushed on. A branch forced
 * back under our push that the mirror sees move moves the accepted head back to the new head (src/item/reduce.ts, droppedPushes).
 */
function underAccepted(edges: readonly OwnEdge[], accepted: string | null, head: string): accepted is string {
  return accepted !== null && accepted !== head && reachedByOwn(edges, head, accepted);
}

/** Whether the mirror's last read of the item (`readAt`, when the read started) began after our push of `accepted` was done. */
function readSincePush(edges: readonly OwnEdge[], accepted: string, readAt: string | null | undefined): boolean {
  if (!readAt) return false;
  const landed = edges.filter((e) => e.to === accepted && e.landedAt).map((e) => Date.parse(e.landedAt!));
  // A push with no recorded end was done before the accepted head moved to it, so any read proves the mirror's head.
  return !landed.length || Date.parse(readAt) > Math.min(...landed);
}

/**
 * Our push the mirror has not seen yet: the mirror's head is under the accepted head by our own pushes alone, and the
 * mirror has not read the PR since that push was done.
 */
export function aheadOfMirror(edges: readonly OwnEdge[], accepted: string | null, head: string, readAt?: string | null): boolean {
  return underAccepted(edges, accepted, head) && !readSincePush(edges, accepted, readAt);
}

/**
 * Our push someone removed: the mirror read the PR after our push of the accepted head was done and still shows a head under
 * it (an author force-pushing their older branch). That head is someone else's move: check 8 reviews it. The accepted head.
 */
export function ownPushUndone(edges: readonly OwnEdge[], accepted: string | null, head: string, readAt?: string | null): string | null {
  return underAccepted(edges, accepted, head) && readSincePush(edges, accepted, readAt) ? accepted : null;
}

/**
 * Whether `head` counts as accepted for reviewFacts and next(): reached from the accepted head by our own pushes, or under it
 * by those alone while the mirror has not read the PR since that push (`readAt`: the start of the mirror's last read of the
 * item; next() then waits for the mirror). The gate and the reducer's start check read headAccepted, which takes only the first.
 */
export function acceptedBy(edges: readonly OwnEdge[], accepted: string | null, head: string, readAt?: string | null): boolean {
  return reachedByOwn(edges, accepted, head) || aheadOfMirror(edges, accepted, head, readAt);
}

/** Own pushes from both records: own_pushes rows (any source; written before every push, kept for rollback) and v2 tasks that pushed. */
export function ownEdges(made: readonly { from: string; to: string; landedAt?: string | null }[], tasks: readonly Task[]): OwnEdge[] {
  const out = new Map<string, OwnEdge>();
  const add = (from: string, to: string, landedAt: string | null) => {
    const key = `${from} ${to}`, known = out.get(key)?.landedAt ?? null;
    // The earliest recorded end: the row's landing comes before the end of the task that pushed.
    out.set(key, { from, to, landedAt: known === null || (landedAt !== null && Date.parse(landedAt) < Date.parse(known)) ? landedAt ?? known : known });
  };
  for (const m of made) add(m.from, m.to, m.landedAt ?? null);
  for (const t of tasks) if (t.outcome === "pushed" && t.headAtStart && t.pushedHead) add(t.headAtStart, t.pushedHead, t.endedAt ?? null);
  return [...out.values()];
}

/**
 * The head a person last saw under `head`, when delta reviews accepted author commits since: walking back from `head`
 * through our own pushes and the delta acceptances that ended after the person's last command (`ItemRow.started`,
 * `approved`, a task they asked for), the `from` of the deepest such acceptance. `none`: no unseen acceptance lies under
 * `head`, so its commits are the person's head and our pushes. `unknown`: the chain forks or an acceptance names no `from`.
 */
export function unseenBase(row: ItemRow, head: string, edges: readonly OwnEdge[], tasks: readonly Task[]): { base: string } | "none" | "unknown" {
  const person = (b: { login: string } | null | undefined): boolean => !!b && b.login !== AUTO_RULE;
  const seenAt = maxIso(
    person(row.started) ? row.started!.at : null, person(row.approved) ? row.approved!.at : null,
    ...tasks.filter((t) => person(t.requestedBy)).map((t) => t.createdAt),
  );
  const deltas = tasks.filter((t) => t.kind === "review" && t.scope === "delta" && t.state === "done" && t.result?.accepted === true
    && t.headAtStart !== null && (seenAt === null || (t.endedAt ?? t.createdAt) > seenAt));
  const reached = new Set([head]);
  const froms = new Set<string>();
  let unnamed = false;
  for (const h of reached) {
    for (const e of edges) if (e.to === h && e.from !== h) reached.add(e.from);
    for (const t of deltas) {
      if (t.headAtStart !== h) continue;
      const from = t.trigger.from;
      if (!from) { unnamed = true; continue; }
      froms.add(from);
      reached.add(from);
    }
  }
  if (unnamed) return "unknown";
  if (!froms.size) return "none";
  // The deepest acceptance's `from`: no other acceptance lies under it.
  const deepest = [...froms].filter((f) => ![...froms].some((g) => g !== f && reachedByOwnOrDelta(edges, deltas, g, f)));
  return deepest.length === 1 ? { base: deepest[0]! } : "unknown";
}

/** Whether `base` lies under `head` through our own pushes and the given delta acceptances. */
function reachedByOwnOrDelta(edges: readonly OwnEdge[], deltas: readonly Task[], base: string, head: string): boolean {
  const reached = new Set([head]);
  for (const h of reached) {
    if (h === base) return true;
    for (const e of edges) if (e.to === h && e.from !== h) reached.add(e.from);
    for (const t of deltas) if (t.headAtStart === h && t.trigger.from) reached.add(t.trigger.from);
  }
  return false;
}

/** Whether the PR's own diff of any `.github/` file differs between two own diffs (`git diff` text), index lines aside. */
export function workflowDiffChanged(before: string, after: string): boolean {
  const chunks = (text: string): Map<string, string> => {
    const out = new Map<string, string>();
    for (const part of text.split(/^(?=diff --git )/m)) {
      const m = /^diff --git a\/(\S+) b\/(\S+)/.exec(part);
      if (!m) continue;
      const body = part.replace(/^index .*$/m, "");
      for (const path of new Set([m[1]!, m[2]!])) if (path.startsWith(".github/")) out.set(path, body);
    }
    return out;
  };
  const [a, b] = [chunks(before), chunks(after)];
  for (const path of new Set([...a.keys(), ...b.keys()])) if (a.get(path) !== b.get(path)) return true;
  return false;
}

// ---- pure: review cover -----------------------------------------------------------------------------------------------------

/** A review task that ended with a reading of the code (not failed, not cancelled). */
const readCode = (t: Task): boolean => t.kind === "review" && t.state === "done" && (t.outcome === "replied" || t.outcome === "needs-decision" || t.outcome === "nothing-to-do");

/**
 * Checks 8–11 from the item's tasks. `fullCovered`: a full review done since the goal started; every later head is either
 * our own pushes or author commits a delta review accepted (else check 8 comes first). `finalCovered`: a final, full or
 * accepted delta review at a head the current head is reached from by our own pushes alone: our fix-up after it owes no
 * new review (owner, 11-26). `reviewDone`: goal review, a full review done since the goal started gave its recommendation.
 * `aheadOfMirror`: the accepted head is our push the mirror has not seen yet (next() waits for the mirror). `readAt` is the start
 * of the mirror's last read of the item: once it is after our push and the head is still under it, someone removed the push.
 */
export function reviewFacts(row: ItemRow, head: string, tasks: readonly Task[], edges: readonly OwnEdge[], readAt?: string | null): ReviewFacts {
  const since = row.started?.at ?? null;
  const reviews = tasks.filter((t) => readCode(t) && (since === null || t.createdAt >= since)).sort((a, b) => b.id - a.id);
  const full = reviews.filter((t) => t.scope === "full");
  const covers = (t: Task) => t.headAtStart !== null && reachedByOwn(edges, t.headAtStart, head);
  const final = reviews.filter((t) => (t.scope === "final" || t.scope === "full" || (t.scope === "delta" && t.result?.accepted === true)) && covers(t));
  return {
    headAccepted: acceptedBy(edges, row.acceptedHead, head, readAt),
    aheadOfMirror: aheadOfMirror(edges, row.acceptedHead, head, readAt),
    ownPushUndone: ownPushUndone(edges, row.acceptedHead, head, readAt),
    fullCovered: full.length > 0,
    finalCovered: final.length > 0,
    reviewDone: row.goal === "review" && full.some((t) => t.outcome === "replied"),
    lastReviewTaskId: reviews[0]?.id ?? null,
    recommendation: reviews[0]?.result?.recommendation ?? null,
  };
}

/** Issue path check 3: the issue review since the goal started gave its recommendation. */
export function issueReviewDone(row: ItemRow, tasks: readonly Task[]): boolean {
  const since = row.started?.at ?? null;
  return row.goal === "review" && tasks.some((t) => readCode(t) && t.scope === "issue" && t.outcome === "replied" && (since === null || t.createdAt >= since));
}

/** The newest issue review task and its recommendation. */
export function issueReview(tasks: readonly Task[]): IssueFacts["review"] {
  const t = tasks.filter((x) => readCode(x) && x.scope === "issue").sort((a, b) => b.id - a.id)[0];
  return t ? { taskId: t.id, recommendation: t.result?.recommendation ?? null } : null;
}

// ---- pure: CI -----------------------------------------------------------------------------------------------------------------

/** Conclusions GitHub gives a run that ended without a verdict on the code: a time-out, a cancel, a runner that never started or was lost. */
export const TRANSIENT_CONCLUSIONS: ReadonlySet<string> = new Set(["timed_out", "cancelled", "startup_failure", "stale"]);

/** The stored checks of a PR, as one reading. */
export type StoredChecksRow = { head: string; overall: string; checks: StoredCheck[] };

/**
 * The CI summary at `head` (design 2.7 checks 15–18) from the stored checks, with the repo's optional checks read as if
 * they had not run. `unreported`: no reading at this head, or nothing ran on a repo that has CI. `pending`: a check still
 * runs, or runs we approved there have not reported. `transient`: every failing check ended with a transient conclusion.
 * The comparison with the default branch, freshness and the fork-run facts are the caller's.
 */
export function ciSummary(o: { head: string; stored: StoredChecksRow | null; optional: readonly string[]; noCi: boolean; approvedRunsPending: boolean }): Pick<CiFacts, "head" | "state" | "total" | "running" | "failing" | "failingChecks" | "failingRunIds" | "transient"> {
  if (!o.stored || o.stored.head !== o.head) return { head: o.head, state: "unreported", total: 0, running: 0, failing: [], failingChecks: [], failingRunIds: [], transient: false };
  const checks = o.stored.checks.filter((c) => !o.optional.includes(c.name));
  const failed = checks.filter((c) => c.state === "failure");
  const running = checks.filter((c) => c.state === "pending").length;
  // Without check names (an older reading) the stored overall decides.
  const overall = o.stored.checks.length ? null : o.stored.overall;
  let state: CiState;
  if (failed.length || overall === "failure") state = "red";
  else if (running || o.approvedRunsPending || overall === "pending") state = "pending";
  else if (checks.some((c) => c.state === "success") || overall === "success") state = "green";
  else state = o.noCi ? "green" : "unreported";
  return {
    head: o.head, state, total: checks.length, running, failingChecks: failed.map((c) => c.name),
    // The mirror names the failing checks; test ids and locations come from the logs (src/mainci/no-new.ts).
    failing: failed.map((c) => ({ id: `check:${c.name}`, check: c.name })),
    failingRunIds: [...new Set(failed.flatMap((c) => (c.run === undefined ? [] : [String(c.run)])))],
    transient: failed.length > 0 && failed.every((c) => c.conclusion !== undefined && TRANSIENT_CONCLUSIONS.has(c.conclusion)),
  };
}

/** The stored check list (JSON text or parsed); none when unreadable. */
export function parseStoredChecks(checks: string | StoredCheck[] | null | undefined): StoredCheck[] {
  if (Array.isArray(checks)) return checks;
  try { const v = JSON.parse(checks ?? "[]") as unknown; return Array.isArray(v) ? (v as StoredCheck[]) : []; } catch { return []; }
}

/** The default branch's failures at a red head as test ids and locations (main_ci_failures), never check names. */
export function failuresOf(keys: Record<string, CheckFailures>): FailingTest[] {
  const out: FailingTest[] = [];
  for (const [check, f] of Object.entries(keys)) {
    for (const t of f.tests) out.push({ id: `test ${t}`, check });
    for (const s of f.steps) for (const k of s.keys) if (!k.startsWith("test ")) out.push({ id: k, location: k, check });
  }
  return out;
}

/**
 * Reruns asked at a head, whether one is in flight, and a fork-run approval GitHub refused there for good, from the outbox.
 * A rerun that failed for good counts too: it used its turn, and its key cannot be sent again. A rerun is in flight while
 * its effect is pending, or sent after the checks were last fetched: GitHub queued the jobs again and the mirror has not
 * seen it, so the failure it still shows is the one already rerun.
 */
function ciEffects(effects: readonly EffectRow[], head: string, checksFetchedAt: string | null): { reruns: number; rerunInFlight: boolean; refused: { at: string; reason: string } | null } {
  let reruns = 0, rerunInFlight = false, refused: { at: string; reason: string } | null = null;
  const fetched = checksFetchedAt ? Date.parse(checksFetchedAt) : Number.NEGATIVE_INFINITY;
  for (const e of effects) {
    const x = e.effect;
    if (x.kind === "rerun-failed" && x.head === head) {
      reruns++;
      if (e.state === "pending" || (e.state === "done" && Date.parse(e.doneAt ?? e.createdAt) >= fetched)) rerunInFlight = true;
    }
    if (x.kind === "approve-runs" && x.head === head && e.state === "failed" && !retired(e)) refused = { at: e.doneAt ?? e.createdAt, reason: e.error ?? "GitHub refused the approval" };
  }
  return { reruns, rerunInFlight, refused };
}

/** The `restart-ci` effects at a head (design 5.1): how many were sent, and the newest one the outbox did not skip. */
function restartAt(effects: readonly EffectRow[], head: string): NonNullable<CiFacts["restart"]> | null {
  const sent = effects.filter((e) => e.effect.kind === "restart-ci" && e.effect.head === head).sort((a, b) => a.id - b.id);
  if (!sent.length) return null;
  const skipped = (e: EffectRow): boolean => e.state === "done" && typeof (e.result as { skipped?: unknown } | null)?.skipped === "string";
  const last = [...sent].reverse().find((e) => !skipped(e));
  if (!last) return { sent: sent.length, last: null };
  const r = last.result as { runs?: unknown; rerun?: unknown } | null;
  return { sent: sent.length, last: { state: last.state, at: last.doneAt ?? last.createdAt, runs: typeof r?.runs === "number" ? r.runs : null, rerun: Array.isArray(r?.rerun) ? r.rerun.length : null, error: last.error } };
}

/**
 * When a PR head was first seen: the mirror's first sight of its commit, else AutoCraft's own push that made it, else the start
 * of the item's ci wait on it. Undefined when none says.
 */
function headSeenAt(head: string, commits: readonly { oid: string; first_seen_at: string | null }[], made: readonly MadePush[], row: ItemRow): string | undefined {
  const w = row.wait;
  return commits.find((c) => c.oid === head)?.first_seen_at ?? made.find((m) => m.to === head)?.at
    ?? (w && w.kind === "ci" && w.ref === refs.head(head) ? w.since : undefined);
}

/**
 * The gate's build and test of AutoCraft's own push that made `head` (design Q5): the newest one the push's task ran on the push's
 * base, ended before the push. The gate pushes only after it passed, so a push it ran for reads as passed.
 */
function gatedBuild(head: string, builds: readonly TaskRecord[], made: readonly MadePush[], tasks: readonly Task[]): TaskRecord | null {
  const push = made.find((m) => m.to === head);
  if (!push) return null;
  const by = tasks.find((t) => t.pushes && t.createdAt <= push.at && (t.endedAt === null || t.endedAt >= push.at));
  if (!by) return null;
  return builds.find((b) => b.hasPatch && b.headSha === push.from && b.state === "done" && b.queuedAt >= by.createdAt && (b.endedAt ?? "") <= push.at) ?? null;
}

/**
 * AutoCraft's build and test of a head in a repo with no CI (design Q5), from its requests (`build-check` effects) and the build
 * tasks of the item (`builds`, newest first): a request in flight or a task queued or running is `running`; the newest task at
 * the head decides once it ended; a task that could not run, or a request that failed for good, is a loss. Without a task at the
 * head, the gate's build of the push that made it counts.
 */
export async function buildCheckOf(db: Db, o: { head: string; builds: readonly TaskRecord[]; effects: readonly EffectRow[]; made: readonly MadePush[]; tasks: readonly Task[] }): Promise<BuildCheck> {
  const reqs = o.effects.filter((e) => e.effect.kind === "build-check" && e.effect.head === o.head);
  const own = o.builds.filter((b) => b.headSha === o.head && !b.hasPatch);
  const reads = new Map<number, BuildTestRead>();
  for (const b of own) reads.set(b.id, await readBuildTest(db, b));
  let lost = 0, lostAt: string | null = null, error: string | null = null;
  const loss = (at: string, why: string | null): void => {
    lost++;
    if (lostAt === null || at > lostAt) { lostAt = at; error = why; }
  };
  for (const b of own) { const r = reads.get(b.id)!; if (r.kind === "lost") loss(b.endedAt ?? b.queuedAt, r.reason); }
  for (const e of reqs) if (e.state === "failed") loss(e.doneAt ?? e.createdAt, e.error);
  const newest = own[0];
  const base = { tries: reqs.length, lost, lostAt, error, taskId: newest?.id ?? null };
  if (reqs.some((e) => e.state === "pending")) return { ...base, state: "running" };
  const r = newest ? reads.get(newest.id)! : null;
  if (r?.kind === "pending") return { ...base, state: "running" };
  if (r?.kind === "passed") return { ...base, state: "passed" };
  if (r?.kind === "failed") return { ...base, state: "failed", step: r.step };
  if (!newest) {
    const gated = gatedBuild(o.head, o.builds, o.made, o.tasks);
    if (gated) return { ...base, taskId: gated.id, state: "passed" };
  }
  return { ...base, state: "none" };
}

/** The build check of a head whose build is not read yet (next() waits for the read). */
const UNREAD_BUILD: BuildCheck = { state: "unread", taskId: null, tries: 0, lost: 0, lostAt: null, error: null };

/** The CI summary a build check gives: one check, AutoCraft's build and test, read in place of GitHub's (design Q5). */
export function buildSummary(head: string, b: BuildCheck): Pick<CiFacts, "head" | "state" | "total" | "running" | "failing" | "failingChecks" | "failingRunIds" | "transient"> {
  const none = { head, total: 1, failingRunIds: [], transient: false };
  if (b.state === "passed") return { ...none, state: "green", running: 0, failing: [], failingChecks: [] };
  if (b.state === "failed") return { ...none, state: "red", running: 0, failing: [{ id: `check:${BUILD_CHECK_NAME}`, check: BUILD_CHECK_NAME }], failingChecks: [BUILD_CHECK_NAME] };
  return { ...none, state: "pending", running: b.state === "running" ? 1 : 0, failing: [], failingChecks: [] };
}

/** CI with a rerun in flight reads as pending: the red the mirror still shows is the run already rerun (design 2.6). */
function withRerun<T extends { state: CiFacts["state"] }>(sum: T, rerunInFlight: boolean): T {
  return sum.state === "red" && rerunInFlight ? { ...sum, state: "pending" } : sum;
}

/** The pending effects GitHub's limit held back (src/effects/outbox.ts pacedResult). */
function pacedOf(effects: readonly EffectRow[]): PacedEffect[] {
  const out: PacedEffect[] = [];
  for (const e of effects) {
    const p = e.state === "pending" && e.effect.key ? pacedResultOf(e.result) : null;
    if (p && e.effect.key) out.push({ key: e.effect.key, ref: p.ref, until: e.nextAt });
  }
  return out;
}

/** The final failure of the close effect sent after the issue's implementation PR merged. */
function closeRefused(effects: readonly EffectRow[], item: ItemKey, pr: number | null): CloseRefused | null {
  if (pr === null) return null;
  const key = implementedCloseKey(item, pr);
  const e = effects.find((x) => x.effect.key === key && x.state === "failed");
  return e ? { at: e.doneAt ?? e.createdAt, reason: e.error ?? "GitHub refused to close the issue" } : null;
}

/** The fork-run facts at a head from ci_run_approvals: runs waiting, and the identity's approval refused (RUNS_DENIED). */
/** The batch PR's running and total checks at the batch commit (MergeFacts.batch.ci); none while no checks are stored there. */
function batchCi(stored: { head_oid: string; overall: string; checks: string | StoredCheck[] | null } | undefined, commit: string | undefined, optional: readonly string[]): { ci?: { running: number; total: number } } {
  if (!stored || !commit) return {};
  const sum = ciSummary({ head: commit, optional, noCi: false, approvedRunsPending: false, stored: { head: stored.head_oid, overall: stored.overall, checks: parseStoredChecks(stored.checks) } });
  return sum.total > 0 ? { ci: { running: sum.running, total: sum.total } } : {};
}

function forkRuns(a: RunApproval | undefined, head: string): { awaiting: boolean; denied: { at: string; reason: string } | null } {
  if (!a || a.head !== head) return { awaiting: false, denied: null };
  return { awaiting: a.runs.length > 0, denied: RUNS_DENIED in a.failed ? { at: a.checkedAt, reason: "GitHub refused the approval of the workflow runs" } : null };
}

/** The most earlier red default-branch heads `fromDefault` compares a PR's failures with, newest first. */
const FROM_DEFAULT_HEADS = 10;
const settledOf = (h: MainHeadSummary): string | null => (["red", "green", "optional"].includes(h.state) ? h.state : h.settled_state);

/**
 * Whether the failures of a PR's red head, which are new by the merge's reading, are the default branch's (design 4.3). A
 * failing check whose log names nothing to compare counts as the default branch's where that check failed there by name
 * (noNewFailures `byName`): it can be neither excused nor fixed by a CI fix.
 * - `fromDefault`: the current default head (`current`) is green, and an earlier red head's failures hold every failure of the
 *   PR, a head the tree CI tested at the PR head holds (`tested`): they came in with the default branch and left it since.
 * - `onDefault`: the default branch is still red (its current head, or the newest settled one while the current one runs), and
 *   its failures there hold every failure of the PR: the item waits for the default branch to turn green.
 * Neither when a log is unread. `heads` caches the repo's stored default-branch heads for one load. A containment that cannot
 * be read, or that `later` defers past the transaction, counts as held: a needless update costs one CI run, while a ci-fix
 * cannot fix the default branch's failure.
 */
/** What fromDefault reads once per repo in one load: the stored default-branch heads and the red-main state. */
type RepoReads = { heads: (repo: string) => Promise<MainHeadSummary[]>; red: (repo: string) => Promise<RedMainState> };

function loadCache(db: Db): RepoReads {
  const heads = new Map<string, Promise<MainHeadSummary[]>>(), red = new Map<string, Promise<RedMainState>>();
  return {
    heads: (repo) => heads.get(repo) ?? heads.set(repo, loadMainCi(db, { repos: [repo] }).then((m) => m.get(repo) ?? [])).get(repo)!,
    red: (repo) => red.get(repo) ?? red.set(repo, redMainState(db, repo)).get(repo)!,
  };
}

async function fromDefault(db: Db, reads: RepoReads, item: ItemKey, head: string, failing: FailingTest[], current: string | null, nowMs: number, deps: Pick<FactsDeps, "readHead" | "tested">, later?: (read: () => Promise<unknown>) => void): Promise<Pick<CiFacts, "fromDefault" | "onDefault">> {
  const repo = item.repo;
  if (!current || !failing.length) return {};
  const rows = await reads.heads(repo);
  const now = rows.find((h) => h.head_sha === current);
  if (!now) return {};
  const holds = async (base: string): Promise<boolean> => (await noNewFailures(db, repo, { head, base }, failing, null, nowMs, deps.readHead, { byName: true })) === true;
  const newestFirst = (a: MainHeadSummary, b: MainHeadSummary): number => (b.committed_at ?? b.first_seen_at).localeCompare(a.committed_at ?? a.first_seen_at);
  if (!["green", "optional"].includes(settledOf(now) ?? "")) {
    const settled = settledOf(now) ? now : rows.filter((h) => h.head_sha !== current && settledOf(h) !== null).sort(newestFirst)[0];
    if (!settled || settledOf(settled) !== "red" || !(await holds(settled.head_sha))) return {};
    const red = await reads.red(repo);
    return { onDefault: { sha: settled.head_sha, checks: [...new Set(failing.flatMap((f) => (f.check ? [f.check] : [])))], ...(red.pr || red.opening ? { redMainPr: true as const } : {}) } };
  }
  const red = rows.filter((h) => h.head_sha !== current && settledOf(h) === "red").sort(newestFirst).slice(0, FROM_DEFAULT_HEADS);
  const matched: string[] = [];
  for (const r of red) if (await holds(r.head_sha)) matched.push(r.head_sha);
  if (!matched.length) return {};
  const held = await testedHolds(deps.tested, item, head, matched, later);
  const sha = matched.find((s) => held === null || held.has(s));
  return sha ? { fromDefault: sha } : {};
}

/**
 * Which of `shas` (default-branch commits) the tree CI tested at a PR head holds: ancestors of the head (the branch took
 * them in), or of the base commit a failing pull_request run at the head names (CI merged the head with it). Null when it
 * cannot be read.
 */
export type TestedHolds = (repo: string, number: number, head: string, shas: readonly string[]) => Promise<Set<string> | null>;

/** Containment answers by `<repo>#<n>@<head>@<sha>`: git ancestry holds for good, and a rerun of a failing run keeps its base. */
const testedCache = new Map<string, boolean>();
const testedKey = (item: ItemKey, head: string, sha: string): string => `${keyOf(item)}@${head}@${sha}`;

/** `TestedHolds` through the cache; `later` (inside a transaction) defers an uncached read and answers null. */
async function testedHolds(read: TestedHolds, item: ItemKey, head: string, shas: readonly string[], later?: (read: () => Promise<unknown>) => void): Promise<Set<string> | null> {
  const known = shas.map((sha) => testedCache.get(testedKey(item, head, sha)));
  if (known.every((x) => x !== undefined)) return new Set(shas.filter((_, i) => known[i]));
  if (later) {
    later(() => testedHolds(read, item, head, shas));
    return null;
  }
  const r = await read(item.repo, item.number, head, shas).catch(() => null);
  if (!r) return null;
  for (const sha of shas) {
    if (testedCache.size >= FRESH_CACHE_MAX) { const oldest = testedCache.keys().next().value; if (oldest !== undefined) testedCache.delete(oldest); }
    testedCache.set(testedKey(item, head, sha), r.has(sha));
  }
  return r;
}

const SHA40 = /^[0-9a-f]{40}$/;

/** The real `TestedHolds`: AutoCraft's clone for ancestry, GitHub for the failing pull_request run's base (`readTested`). */
function gitTested(root = fixupDir(), tested: TestedRead = readTested): TestedHolds {
  return async (repo, number, head, shas) => {
    if (!SHARED_NAME.test(repo) || !SHA40.test(head) || !shas.every((s) => SHA40.test(s))) return null;
    const git = new Git(exec, root, repo), org = ownerOf(repo);
    try {
      if (!await git.fetchCommit(org, repo, head)) {
        await git.fetchPr(org, repo, number).catch(() => null);
        if (!await git.fetchCommit(org, repo, head)) return null;
      }
      const base = (await tested(repo, number, head)).base;
      const tips = [head, ...(base && await git.fetchCommit(org, repo, base) ? [base] : [])];
      const out = new Set<string>();
      for (const sha of shas) {
        if (!await git.fetchCommit(org, repo, sha)) continue;
        for (const tip of tips) if ((await git.git(["merge-base", "--is-ancestor", sha, tip])).code === 0) { out.add(sha); break; }
      }
      return out;
    } catch {
      return null;
    }
  };
}

/** The no-new-failures reading of a red head (design 4.3). A red-main PR's targets count as red: a failing target check, or targets not yet read, is no pass. */
async function noNew(db: Db, repo: string, head: string, failing: FailingTest[], failingChecks: string[], redMain: FailingTest[] | null, read: HeadRead, inTx: Parameters<typeof noNewFailures>[7] = {}): Promise<boolean | "unknown"> {
  if (redMain) {
    if (!redMain.length) return false;
    const targetChecks = new Set(redMain.flatMap((t) => (t.check ? [t.check] : [])));
    if (failingChecks.some((c) => targetChecks.has(c))) return false;
  }
  return await noNewFailures(db, repo, { head, base: null }, failing, null, Date.now(), read, inTx);
}

/**
 * The log triage of a red head whose checks all ended (src/task/ci-triage.ts), from the head's read the no-new-failures reading
 * made: a network or runner error with no error in the code makes it transient, and failed tests nothing ties to the PR's changed
 * files (`prFiles`) are flaky. Nothing while no read of the head exists yet: the reading after it comes back here.
 */
async function triageAt(db: Db, repo: string, sum: Pick<CiFacts, "head" | "state" | "running" | "failingChecks" | "transient">, prFiles: string[]): Promise<Partial<Pick<CiFacts, "transient" | "flakyTests">>> {
  if (sum.state !== "red" || sum.running > 0 || sum.transient) return {};
  const read = await knownHeadRead(db, repo, sum.head);
  if (!read) return {};
  if (infraOnly(read, sum.failingChecks)) return { transient: true };
  const flaky = unrelatedTests(read, sum.failingChecks, prFiles);
  return flaky.length ? { flakyTests: flaky } : {};
}

// ---- pure: live tasks ---------------------------------------------------------------------------------------------------------

export function liveOf(tasks: readonly Task[]): LiveTasks {
  const live = tasks.filter((t) => t.state === "queued" || t.state === "running").sort((a, b) => a.id - b.id);
  const pushing = live.find((t) => t.pushes);
  return {
    pushing: pushing ? { task: pushing, claimed: pushing.state === "running" } : null,
    readOnly: live.filter((t) => !t.pushes).map((t) => ({ task: t, claimed: t.state === "running" })),
  };
}

// ---- resources: pauses, pods -----------------------------------------------------------------------------------------------

const MODEL_KINDS = TASK_KINDS.filter((k) => !HARNESS_KINDS.includes(k));
const WRITE = new Set(["write", "maintain", "admin"]);

/**
 * Work the automatic rule took up and no person started or approved: the only work a switch or the surge breaker pauses
 * (owner, 11-28). A person's start, approval or `take` (which moves the rule's approval to the taker) makes it theirs.
 */
const automatic = (row: ItemRow): boolean => {
  const by = [row.started, row.approved].filter((b) => b !== null);
  return by.length > 0 && by.every((b) => b.login === AUTO_RULE);
};

/**
 * The pause covering each step (design 5.1 paused). The global pipeline switch and the repo's switch pause only automatic
 * work, and the outside-surge breaker only automatic work on an outside author's item; the repo's merge breaker and the
 * merge's daily limit pause any merge, the breaker not a merge that ends it (`endsBreaker`).
 * A task a person asked for passes the switch and surge pauses of its kind (queuedHold). The global switch's ref is `switch:*`.
 */
export function pausesOf(o: { row: ItemRow; repo: string; repoOn: boolean; pipelineOn: boolean; outside: boolean; trips: ReadonlySet<string>; mergeLimit: { until: string } | null; endsBreaker?: boolean }): Partial<Record<TaskKind | "merge", Pause>> {
  const out: Partial<Record<TaskKind | "merge", Pause>> = {};
  const auto = automatic(o.row);
  for (const step of [...TASK_KINDS, "merge"] as const) {
    if (auto && !o.pipelineOn) out[step] = { ref: refs.switch("*"), by: "switch", step };
    else if (auto && !o.repoOn) out[step] = { ref: refs.switch(o.repo), by: "switch", step };
    else if (auto && o.outside && o.trips.has(OUTSIDE_SURGE_KEY)) out[step] = { ref: "surge", by: "surge", step };
    // A post-merge review's security, data-loss or unclassed finding pauses every merge of the repo but those that end the pause (src/item/merge-breaker.ts).
    else if (step === "merge" && !o.endsBreaker && o.trips.has(mergeBreakerKey(o.repo))) out[step] = { ref: refs.breaker("merge", o.repo), by: "breaker", step };
    else if (step === "merge" && o.mergeLimit) out[step] = { ref: refs.limit("merge"), by: "limit", step, until: o.mergeLimit.until };
  }
  return out;
}

/**
 * Why an autorepin still waits on its upstream pull request (design 7.1), with what ends the wait. The mirror decides while it
 * has the pull request open (an `item` wait its merge or close ends), closed, or merged with no `via`. GitHub decides when the
 * mirror does not have it, or it merged and the commit must reach a `via` branch first: no event marks either, so it waits
 * `github` and the registered poll reads the pin outside the reducer's transaction (`readPins`). Until a reading exists, the
 * wait's own last reading stands. No GitHub read happens here.
 */
function repinWaits(deps: FactsDeps, r: RepinOf, mirrored: string | null | undefined, wait: Wait | null): Omit<RepinFacts, "item"> {
  if (mirrored === "OPEN") return { waits: "the upstream pull request is open" };
  if (mirrored !== undefined && (mirrored !== "MERGED" || r.via === null)) return { waits: null };
  const via = r.via === null ? {} : { via: r.via };
  const key = itemId(r.upstream);
  if (deps.pins.has(key)) {
    const why = deps.pins.get(key) ?? null;
    return why === null ? { waits: null } : { waits: why, on: "github", ...via };
  }
  const last = wait?.kind === "github" && wait.detail.what === "upstream" && wait.detail.item && itemId(wait.detail.item) === key ? wait.detail.reason : undefined;
  return { waits: last ?? "not read from GitHub yet", on: "github", ...via };
}

/**
 * Reads the pins of an item's live autorepins from GitHub while it waits `github` on an upstream (the registered poll), outside
 * any transaction; the reducer passes them in as FactsDeps.pins, by upstream id. Empty for an item in any other wait. A failed
 * read gives no reading, so the wait's last one stands and the next poll reads again.
 */
export async function readPins(db: Db, item: ItemKey, o?: { read?: (db: Db, target: RepinTarget) => Promise<RepinPin> }): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  const row = (await loadItemRows(db, [item])).get(keyOf(item));
  if (!row || row.wait?.kind !== "github" || row.wait.detail.what !== "upstream") return out;
  const read = o?.read ?? ((d: Db, t: RepinTarget) => repinPin(d, t));
  const live = (await liveTasksMany(db, [item])).get(keyOf(item)) ?? [];
  for (const r of repinsOf([...live, ...row.requests])) {
    const key = itemId(r.upstream);
    if (out.has(key)) continue;
    const pin = await read(db, { ref: { owner: null, name: r.upstream.repo, number: r.upstream.number }, via: r.via }).catch(() => null);
    if (pin) out.set(key, pin.state === "wait" ? pin.why : null);
  }
  return out;
}

/** How far back the item's history is read for a failed-alone event's tests. */
const ALONE_LINES = 200;

/** The tests a failed-alone merge event of `batch` names, newest event first; none when the history no longer holds it. */
function failingAlone(lines: readonly EventLine[], batch: number): FailingTest[] {
  for (const l of [...lines].reverse()) {
    const d = l.data as { kind?: string; event?: { kind?: string; batch?: number; failing?: FailingTest[] } } | null;
    if (d?.kind === "merge-event" && d.event?.kind === "failed-alone" && d.event.batch === batch) return d.event.failing ?? [];
  }
  return [];
}

/** The environments item sessions may run in (src/task/workspace.ts sessionEnv): enabled, kubernetes, neither confidential nor a warm producer. */
const sessionEnvs = (envs: readonly EnvRecord[]): EnvRecord[] =>
  envs.filter((e) => e.enabled && e.kind === "kubernetes" && !e.confidential && !envSettings(e).warmWriter);

/**
 * Whether pods can start. Every repo's workspace runs in the one session environment: a workspace can start while it is the
 * only one, its health check does not fail, and it has a free workspace slot (`pool.active`, the workspaces starting, seeding
 * or ready, below its `workspaceSlots`), or the item's live pushing session already holds a ready workspace (`pool.holds`),
 * which its next task reuses. A read-only task always takes a new workspace, and only while a slot stays free after it for
 * pushing tasks (with one slot, while it is free). A build pod (lint) runs on any enabled environment that takes PR code.
 * `readyAt`: when a workspace of the item's repo got ready.
 */
export function podsOf(envs: readonly EnvRecord[], pool: { active: number; holds?: boolean; readyAt?: string } = { active: 0 }): PodFacts {
  const ok = (e: EnvRecord): boolean => e.enabled && e.health?.state !== "fail";
  const session = sessionEnvs(envs);
  // Not exactly one session environment is a misconfiguration no pod event ends: an infra wait on layer workspace.
  const misconfigured = sessionEnvProblem(session.length);
  const build = envs.some((e) => !e.confidential && ok(e));
  if (misconfigured) return { workspace: false, build, misconfigured };
  const env = session[0]!;
  const slots = envSettings(env).workspaceSlots;
  return {
    workspace: ok(env) && (pool.active < slots || !!pool.holds), readOnly: ok(env) && pool.active < Math.max(1, slots - 1), build,
    ...(env.enabled && env.health?.state === "fail" ? { unhealthy: env.label || env.id } : {}), ...(pool.readyAt !== undefined && { readyAt: pool.readyAt }),
  };
}

/** The workspace states that hold a slot of the session environment: requested ones too, which start as soon as they can. */
const SLOT_STATES: WorkspaceStateName[] = ["requested", ...POD_STATES];

/**
 * The session environment's slot use for podsOf: the workspaces that hold a slot, plus the claimed model runs that have none
 * yet (a run's workspace is recorded only once it is ready) and whose session holds no workspace counted already; and, only
 * when no slot is free, the items whose live pushing session holds a ready one (by `<repo>#<n>`). Availability is a read: a
 * claim checks it again inside its write transaction (workspaceSlotFree), so task jobs claiming at once cannot over-claim.
 * `readyAt`: per repo, when its newest ready workspace got ready.
 */
async function workspacePool(db: Db, envs: readonly EnvRecord[]): Promise<{ active: number; holders: Set<string>; readyAt: Map<string, string> }> {
  const session = sessionEnvs(envs);
  if (session.length !== 1) return { active: 0, holders: new Set(), readyAt: new Map() };
  const env = session[0]!;
  const slots = envSettings(env).workspaceSlots;
  const rows = [...(await loadWorkspaces(db, { env: env.id, states: SLOT_STATES })).values()];
  const readyAt = new Map<string, string>();
  for (const w of rows) if (w.state === "ready" && w.state_at && w.state_at > (readyAt.get(w.repo) ?? "")) readyAt.set(w.repo, w.state_at);
  let active = rows.length;
  if (active >= slots) return { active, holders: await holdersOf(db, rows), readyAt };
  const unplaced = (await liveRuns(db)).filter((r) => r.runner !== null && r.workspaceId === null);
  if (active + unplaced.length < slots) return { active: active + unplaced.length, holders: new Set(), readyAt };
  const counted = new Set(rows.map((w) => String(w.id)));
  const sessions = await liveSessions(db);
  const holding = new Set(sessions.filter((s) => s.workspaceId !== null && counted.has(s.workspaceId)).map((s) => s.id));
  const formHolding = new Set(sessions.filter((s) => holding.has(s.id)).map((s) => `${keyOf(s.item)} ${s.form}`));
  for (const r of unplaced) {
    const t = await loadTask(db, r.taskId);
    if (!t || HARNESS_KINDS.includes(t.kind)) continue;
    // The run's session reuses (or is making) a workspace counted above.
    if ((t.sessionId !== null && holding.has(t.sessionId)) || formHolding.has(`${keyOf(t.item)} ${t.pushes ? "push" : "read-only"}`)) continue;
    active++;
  }
  return { active, holders: active >= slots ? await holdersOf(db, rows) : new Set(), readyAt };
}

/** The items whose live pushing session holds a ready workspace among `rows` (by `<repo>#<n>`): their next task reuses it. */
async function holdersOf(db: Db, rows: readonly { id: number; state: string }[]): Promise<Set<string>> {
  const ready = new Set(rows.filter((w) => w.state === "ready").map((w) => String(w.id)));
  return new Set((await liveSessions(db)).filter((s) => s.form === "push" && s.workspaceId !== null && ready.has(s.workspaceId)).map((s) => keyOf(s.item)));
}

/**
 * Whether a model task of `item` may take a workspace now (podsOf's workspace fact for a pushing task, its readOnly fact for
 * any other, read afresh). A claim calls it inside its write transaction, which every writer takes in turn, so it sees every
 * claim before it.
 */
export async function workspaceSlotFree(db: Db, item: ItemKey, nowMs: number, pushes = true): Promise<boolean> {
  const envs = await loadEnvs(db, { enabled: true, nowMs });
  const pool = await workspacePool(db, envs);
  const pods = podsOf(envs, { active: pool.active, holds: pool.holders.has(keyOf(item)) });
  return pushes ? pods.workspace : pods.readOnly ?? pods.workspace;
}

/** The items among `keys` whose author is outside (src/data/intake isOutsideAuthor), by `<repo>#<n>`. */
async function outsideItems(db: Db, keys: ItemKey[]): Promise<Set<string>> {
  if (!keys.length) return new Set();
  const [items, insiders] = await db.together(() => Promise.all([loadItems(db, keys, "text"), loadInsiders(db)]));
  return new Set([...items].filter(([, r]) => isOutsideAuthor(r, insiders)).map(([key]) => key));
}

// ---- loading ------------------------------------------------------------------------------------------------------------------

const keyOf = (k: ItemKey): string => itemId(k);
/** The issue numbers a PR's mirrored `closing_issues` (a JSON array of numbers in its repo) names. */
const closingOf = (json: string | null | undefined): number[] => {
  try {
    const v: unknown = JSON.parse(json ?? "[]");
    return Array.isArray(v) ? v.filter((n): n is number => typeof n === "number") : [];
  } catch {
    return [];
  }
};
/** The key of ci_run_approvals readings (src/data/merge/read.ts headOf). */
const headOf = (repo: string, number: number, head: string): string => `${repo}#${number}@${head}`;
const maxIso = (...xs: (string | null | undefined)[]): string | null => xs.reduce<string | null>((a, x) => (x && (a === null || x > a) ? x : a), null);
const dayStartOf = (now: string): string => `${now.slice(0, 10)}T00:00:00.000Z`;
const nextDayOf = (now: string): string => new Date(Date.parse(dayStartOf(now)) + 86_400_000).toISOString();
/** A live or requested autorepin's upstream pull request and the branch its merge must reach, as its task names them. */
type RepinOf = { upstream: ItemKey; via: string | null };
/** The upstreams of the autorepins among these tasks and specs (TaskTrigger.upstream). */
const repinsOf = (specs: readonly (Task | TaskSpec)[]): RepinOf[] =>
  specs.flatMap((s) => (s.kind === "do" && s.trigger.preset === "autorepin" && s.trigger.upstream && (!("state" in s) || s.state === "queued" || s.state === "running")
    ? [{ upstream: s.trigger.upstream, via: s.trigger.via ?? null }] : []));
const prState = (s: string | null | undefined): "open" | "merged" | "closed" => (s === "OPEN" ? "open" : s === "MERGED" ? "merged" : "closed");

/**
 * The red-main PRs among `prs`, by `<repo>#<n>`, with the default-branch head each was cut from. A PR is one only when AutoCraft
 * opened it, its branch is a red-main branch, and its head lives in the repo itself or in the pipeline account's fork: anyone can
 * open a fork PR from a branch with that name. AutoCraft opened it when the repo's done open-red-main-pr effect names it
 * (`opened`, from redMainState) or the PR carries the red-main intent (`intent`): the open effect's writer applies the intent
 * while the effect is still pending, so the facts of the PR's first step know it only from the intent.
 */
export function redMainPrs(prs: { item: ItemKey; headRef: string | null; headRepo: string | null; intent?: boolean }[], opened: ReadonlyMap<string, ItemKey | null>, pipelineLogin: string | null): Map<string, string> {
  const out = new Map<string, string>();
  for (const p of prs) {
    if (opened.get(p.item.repo)?.number !== p.item.number && !p.intent) continue;
    const head = p.headRef ? redMainHead(p.headRef) : null;
    if (!head || !p.headRepo) continue;
    const headOwner = p.headRepo.split("/")[0]!.toLowerCase();
    const own = !isFork({ repo: p.item.repo, head_repo: p.headRepo }) || (!!pipelineLogin && headOwner === pipelineLogin.toLowerCase());
    if (own) out.set(keyOf(p.item), head);
  }
  return out;
}

/** Whether a PR's head differs from its base, by GitHub's counts of the head; `unread` while the mirror has none. */
function changeOf(it: { changed_files: number | null; additions: number | null; deletions: number | null }): "none" | "some" | "unread" {
  const counts = [it.changed_files, it.additions, it.deletions];
  if (counts.some((n) => n !== null && Number(n) > 0)) return "some";
  return counts.every((n) => n !== null) ? "none" : "unread";
}

/** The row carries the red-main intent: only src/item/red-main.ts gives a command with via `red-main`, and the reducer keeps the targets it found. */
const redIntentOf = (row: ItemRow): boolean => row.redMain !== null || row.approved?.via === "red-main" || row.started?.via === "red-main";

/** The facts of one item; null when the item is not in the mirror, its repo is not tracked, or it has no item_state row. */
export async function loadFacts(db: Db, item: ItemKey, now: string, deps?: Partial<FactsDeps>): Promise<Facts | null> {
  return (await loadFactsMany(db, [item], now, deps)).get(keyOf(item)) ?? null;
}

/** The facts of many items in one wave of reads (re-checks, the sweep), by `<repo>#<n>`. Items loadFacts gives null for are left out. */
export async function loadFactsMany(db: Db, items: ItemKey[], now: string, depsIn?: Partial<FactsDeps>): Promise<Map<string, Facts>> {
  const out = new Map<string, Facts>();
  if (!items.length) return out;
  const deps: FactsDeps = { ...realDeps(), ...depsIn };
  const nowMs = Date.parse(now);
  const uniq = [...new Map(items.map((k) => [keyOf(k), k])).values()];
  const repoNames = [...new Set(uniq.map((k) => k.repo))];

  // Wave 1: the rows and what every item reads.
  const [rows, tracked, repoRows, latestMain, live, optionalOf, noCi, trips, limits, cfg, links, repoDeps] = await db.together(() => Promise.all([
    loadItemRows(db, uniq), loadTrackedRepos(db, repoNames), loadRepos(db, { names: repoNames }), loadLatestMainHeads(db, repoNames),
    liveTasksMany(db, uniq), optionalChecksOf(db), reposWithNoCi(db, repoNames), loadTrips(db, { active: true }), loadStageLimits(db, MERGE_LIMIT_DEFAULTS), readConfig(db, ["pipeline_enabled", "pipeline_login"]),
    loadLinks(db, uniq), loadRepoDeps(db, { repos: repoNames }),
  ]));
  const depRepos = new Set(repoDeps.map((d) => d.repo));
  const depSlugs = await slugsOf(uniq.map((k) => k.repo));
  const present = uniq.filter((k) => rows.has(keyOf(k)) && tracked.has(k.repo));
  if (!present.length) return out;
  const rowOf = (k: ItemKey): ItemRow => rows.get(keyOf(k))!;
  const prKeys = present.filter((k) => rowOf(k).kind === "pr");
  const issueKeys = present.filter((k) => rowOf(k).kind === "issue");
  const implKeys = issueKeys.flatMap((k) => { const n = rowOf(k).prNumber; return n === null ? [] : [{ repo: k.repo, number: n }]; });
  const permPairs = present.flatMap((k) => { const as = runsAs(rowOf(k)); return as ? [{ login: as, repo: k.repo }] : []; });
  // The upstream pull requests of live and requested autorepins (design 7.1), as their tasks name them.
  const repinOf = new Map(present.map((k) => [keyOf(k), repinsOf([...(live.get(keyOf(k)) ?? []), ...rowOf(k).requests])]));
  // What the items wait on (found links, less what a person ignored) and the items that wait on them.
  const foundOf = (k: ItemKey): ItemLink[] => (links.from.get(keyOf(k)) ?? []).filter((l) => l.source !== "command" && !linkIgnored(rowOf(k).ignored, l));
  const dependentKeys = [...new Map(present.flatMap((k) => (links.to.get(keyOf(k)) ?? []).filter((l) => l.source !== "command").map((l) => [keyOf(l.item), l.item] as const))).values()];
  // The other repos the links name: an item of one that is not public is shown without its name.
  const linkRepos = [...new Set(present.flatMap((k) => [...(links.from.get(keyOf(k)) ?? []).map((l) => l.on.repo), ...(links.to.get(keyOf(k)) ?? []).map((l) => l.item.repo)]))];
  const upKeys = [...new Map([
    ...[...repinOf.values()].flat().map((r) => [keyOf(r.upstream), r.upstream] as const),
    ...present.flatMap((k) => foundOf(k).map((l) => [keyOf(l.on), l.on] as const)),
  ]).values()];
  // A cycle of waits is followed only for a PR with goal merge that waits on a link; the wait graph is read once for all of them.
  const cycleCandidates = present.some((k) => rowOf(k).kind === "pr" && rowOf(k).goal === "merge" && foundOf(k).length > 0);
  const mergeLimit = limits.get("merge")?.perDay ?? null;
  const limitSince = maxIso(dayStartOf(now), limits.get("merge")?.resetAt) ?? dayStartOf(now);

  // Wave 2: the mirror, the item's own records, merge state and resources. The runner routing reads no started work: it
  // routes by the row's approver and starter.
  const [prs, issues, impls, upstreams, checks, commits, files, made, approvals, batches, failedBatches, perms, tokens, snapshot, envs, merged, own, reads, quiet, dependents, prDeps, waitGraph, linkRepoRows] = await db.together(() => Promise.all([
    loadPrMirror(db, prKeys), loadItems(db, issueKeys, "card"), loadItems(db, implKeys, "ref"), loadItems(db, upKeys, "ref"), loadChecks(db, prKeys), loadCommits(db, prKeys), loadFiles(db, prKeys),
    loadMadePushes(db, prKeys), loadRunApprovals(db, prKeys), loadBatchMembership(db, prKeys), loadFailedBatches(db, prKeys),
    loadPermissions(db, permPairs), loadUserTokenStatus(db, [...new Set(permPairs.map((p) => p.login))]),
    loadRouteView(db, nowMs),
    loadEnvs(db, { enabled: true, nowMs }),
    mergeLimit === null ? Promise.resolve(null) : countMerges(db, { since: limitSince }),
    Promise.all(present.map(async (k) => {
      const [question, tasks, effects] = await Promise.all([openQuestion(db, k), tasksOf(db, k, { limit: 500 }), effectsOf(db, k)]);
      return { k, question, tasks, effects };
    })),
    loadItemReads(db, prKeys),
    prKeys.length ? loadQuiet(db, prKeys.map(keyOf)) : Promise.resolve(new Set<string>()),
    dependentKeys.length ? loadItemRows(db, dependentKeys) : Promise.resolve(new Map<string, ItemRow>()),
    loadPrDeps(db, prKeys),
    cycleCandidates ? loadWaitGraph(db) : Promise.resolve([] as WaitEdge[]),
    linkRepos.length ? loadRepos(db, { names: linkRepos, all: true }) : Promise.resolve(new Map<string, { visibility: string | null }>()),
  ]));

  // Wave 3: comments by each item's author (one read per author), the batches and the car below, a red-main PR's targets, tries.
  const authorOf = new Map<string, string>();
  for (const k of prKeys) { const a = prs.get(keyOf(k))?.item.author; if (a) authorOf.set(keyOf(k), a); }
  for (const k of issueKeys) { const a = issues.get(keyOf(k))?.author; if (a) authorOf.set(keyOf(k), a); }
  const byAuthor = new Map<string, ItemKey[]>();
  for (const k of present) { const a = authorOf.get(keyOf(k)); if (a) (byAuthor.get(a) ?? byAuthor.set(a, []).get(a)!).push(k); }
  // Only repos with a PR on a red-main branch name read their red-main state; the branch name alone proves nothing.
  const onRedBranch = prKeys.filter((k) => redMainHead(prs.get(keyOf(k))?.item.head_ref ?? ""));
  const redRepos = [...new Set(onRedBranch.map((k) => k.repo))];
  const repoReads = loadCache(db);
  const redStates = new Map(await db.together(() => Promise.all(redRepos.map(async (r) => [r, (await repoReads.red(r)).pr] as const))));
  const intents = new Set(await db.together(() => Promise.all(onRedBranch.map(async (k) => (redIntentOf(rowOf(k)) || (await eventApplied(db, k, redMainIntentKey(k))) ? [keyOf(k)] : []))).then((xs) => xs.flat())));
  const redHeads = redMainPrs(prKeys.flatMap((k) => { const it = prs.get(keyOf(k))?.item; return it ? [{ item: k, headRef: it.head_ref, headRepo: it.head_repo, intent: intents.has(keyOf(k)) }] : []; }),
    redStates, cfg.pipelineLogin);
  const headOfItem = (k: ItemKey): string | null => (rowOf(k).kind === "pr" ? prs.get(keyOf(k))?.item.head_oid ?? null : null);
  // The surge breaker pauses automatic work on outside authors' items only: who is outside is read only while it is tripped.
  const surgeOn = trips.has(OUTSIDE_SURGE_KEY);
  // Failed tries of AutoCraft's own fault count only under the code they failed on: new code's release of own faults ends them.
  const releasedAt = (await loadCoreHealth(db)).releasedAt ?? null;
  const [commentStats, batchRows, mainFails, tries, outside, pool, landings, identity] = await db.together(() => Promise.all([
    Promise.all([...byAuthor].map(([author, ks]) => loadCommentStats(db, ks, { authors: [author] }))).then((ms) => new Map(ms.flatMap((m) => [...m]))),
    loadBatches(db, [...new Set([...batches.values()].map((b) => b.batchId))]),
    Promise.all([...redHeads].map(async ([key, sha]) => [key, await loadMainFailures(db, key.slice(0, key.lastIndexOf("#")), sha)] as const)).then((xs) => new Map(xs)),
    Promise.all(present.map(async (k) => [keyOf(k), await triesAt(db, k, headOfItem(k), rowOf(k).triesSince, releasedAt)] as const)).then((xs) => new Map(xs)),
    surgeOn ? outsideItems(db, present.filter((k) => automatic(rowOf(k)))) : Promise.resolve(new Set<string>()),
    workspacePool(db, envs),
    loadLanding(db, prKeys.flatMap((k) => { const head = headOfItem(k); return head ? [{ ...k, head }] : []; })),
    prKeys.length ? githubIdentity(db) : Promise.resolve(null),
  ]));
  // A batch that failed with this PR alone at its head; a person's close or requested changes is a refusal, not a CI failure.
  const aloneOf = new Map(prKeys.flatMap((k) => {
    const head = headOfItem(k), b = head ? failedBatches.get(headOf(k.repo, k.number, head)) : undefined;
    return b && b.summary !== CLOSED_BY_PERSON && b.summary !== BLOCKED_BY_REVIEW ? [[keyOf(k), b.id] as const] : [];
  }));
  const [aloneBatches, released] = await db.together(() => Promise.all([
    aloneOf.size ? loadBatches(db, [...new Set(aloneOf.values())]) : Promise.resolve(new Map<number, never>()),
    loadReleasedHeads(db, prKeys),
  ]));
  // A head that failed alone in a batch, whether the batch still holds it or was set aside: the batch tested it on a newer default
  // branch than its own CI did and found it red there, so its own CI says nothing about merging it now (design 4.2: the queue tests it
  // again in a batch).
  const failedAloneHere = new Set([...aloneOf.keys(), ...prKeys.flatMap((k) => { const head = headOfItem(k); return head && released.has(headOf(k.repo, k.number, head)) ? [keyOf(k)] : []; })]);
  // Once a ci-fix of this failure ended without clearing it and the default branch moved past the batch's base, the failure may be
  // gone with the change on it: the PR is batched again on the new base, and a failure that is its own fails alone again there,
  // where it gets its own ci-fix (and the retry rule's question). Every failure gets its ci-fix before the PR joins another batch.
  const tasksOfKey = new Map(own.map((o) => [keyOf(o.k), o.tasks] as const));
  for (const [key, batch] of aloneOf) {
    const b = aloneBatches.get(batch), main = latestMain.get(key.slice(0, key.lastIndexOf("#")))?.head_sha ?? null;
    const fixEnded = (tasksOfKey.get(key) ?? []).some((t) => t.kind === "ci-fix" && t.trigger.failedBatch?.id === batch && t.state === "done");
    if (b && main && main !== (b.root_sha ?? b.base_sha) && fixEnded) aloneOf.delete(key);
  }
  const failedAlone = new Map(await db.together(() => Promise.all([...aloneOf].map(async ([key, batch]) => {
    const k = present.find((x) => keyOf(x) === key)!;
    const b = aloneBatches.get(batch);
    return [key, { batch, commit: b?.commit_sha ?? null, summary: b?.summary ?? null, failing: failingAlone(await eventLines(db, k, { limit: ALONE_LINES }), batch) }] as const;
  }))));
  const belowIds = [...new Set([...batchRows.values()].flatMap((b) => (b.below_id == null ? [] : [b.below_id])))];
  const batchPrs = [...batchRows.values()].flatMap((b) => (b.pr_number == null ? [] : [{ repo: b.repo, number: b.pr_number }]));
  const [below, batchChecks] = await db.together(() => Promise.all([
    belowIds.length ? loadBatches(db, belowIds) : Promise.resolve(new Map<number, never>()),
    batchPrs.length ? loadChecks(db, batchPrs) : Promise.resolve(new Map<string, never>()),
  ]));

  // A repo with no CI: AutoCraft's build and test is the check of a merge-goal PR head that has no GitHub check (design Q5).
  const noCiKeys = prKeys.filter((k) => noCi.has(k.repo) && rowOf(k).goal === "merge");
  const builds = noCiKeys.length ? await loadStepTasks(db, BUILD_CHECK_STEP, noCiKeys) : new Map<string, TaskRecord[]>();
  const medians = new Map<string, Promise<number | null>>();
  const medianOf = (repo: string): Promise<number | null> => medians.get(repo) ?? medians.set(repo, ciMedianMsOf(db, repo)).get(repo)!;

  // PRs whose unknown mergeable state GitHub did not compute when asked (src/merge/mergeable.ts), read only where it is unknown.
  const unknownHeads = new Map(prKeys.flatMap((k) => {
    const h = headOfItem(k), m = checks.get(keyOf(k));
    return h && !(m?.head_oid === h && (m.mergeable === "MERGEABLE" || m.mergeable === "CONFLICTING")) ? [[keyOf(k), h] as const] : [];
  }));
  const stuck = await stuckHeads(db, unknownHeads);
  const mainNows = new Map<string, ReturnType<typeof mainNow>>();
  const mergeLimitHit = mergeLimit !== null && merged !== null && merged >= mergeLimit ? { until: nextDayOf(now) } : null;
  const tripSet = new Set(trips.keys());
  // While a repo's merges are paused, the merges that end the pause (endsMergeBreaker) read their texts and the pause's causes.
  const pausedRepos = repoNames.filter((r) => trips.has(mergeBreakerKey(r)));
  const breakerEnds: Map<string, BreakerEnds> = pausedRepos.length ? await mergeBreakerEnds(db, trips.values(), pausedRepos) : new Map();
  const pausedPrs = prKeys.filter((k) => breakerEnds.has(k.repo));
  const prTexts = pausedPrs.length ? await loadItems(db, pausedPrs, "text") : new Map<string, never>();
  const endsBreaker = (k: ItemKey, redMain: boolean): boolean => {
    const ends = breakerEnds.get(k.repo);
    if (!ends) return false;
    const kind = rowOf(k).kind, text = prTexts.get(keyOf(k));
    return endsMergeBreaker(ends, { number: k.number, kind, closing: closingOf(text?.closing_issues), title: text?.title ?? "", body: text?.body ?? "", redMain });
  };
  const health = new Map<HealthLayer, Promise<boolean>>();
  const healthy = (l: HealthLayer): Promise<boolean> => health.get(l) ?? health.set(l, deps.layerHealthy(l, db)).get(l)!;
  const deferred = deps.readLater !== undefined && db.inTransaction();
  const knownBuildAt = async (repo: string, head: string): Promise<boolean | "unread"> => {
    const hit = knownBuildCache.get(`${repo}@${head}`);
    if (hit !== undefined) return hit;
    if (deferred) { deps.readLater!(`known-build:${repo}@${head}`, () => readKnownBuildInto(deps.knownBuild, repo, head)); return "unread"; }
    return (await readKnownBuildInto(deps.knownBuild, repo, head)) ?? "unread";
  };

  /**
   * An item's relations (LinkFacts). What waits on it: the open dependants with goal merge, not parked, whose link to it they
   * did not ignore. A cycle is followed in the wait graph for a PR with goal merge, and the first PR of the chain by repo and
   * number asks; the others wait on their links.
   */
  const linkFactsOf = (k: ItemKey, row: ItemRow, tasks: readonly Task[], itemHead: string | null): LinkFacts => {
    const key = keyOf(k);
    const neededBy = new Map<string, ItemKey>();
    const people = new Map<string, string>();
    for (const l of links.to.get(key) ?? []) {
      if (l.source === "command") continue;
      const r = dependents.get(keyOf(l.item));
      if (!r || r.goal !== "merge" || r.parked || r.state === "merged" || r.state === "closed" || linkIgnored(r.ignored, l)) continue;
      neededBy.set(keyOf(l.item), l.item);
      for (const login of [r.started?.login, r.approved?.login]) if (login && login !== AUTO_RULE) people.set(login.toLowerCase(), login);
    }
    const waitsOn = foundOf(k).map((l): WaitLink => {
      const st = upstreams.get(keyOf(l.on))?.state;
      // Once per item and upstream: a repin that left the pin as it was is not tried again; the PR goes on with the pin it has.
      const ran = tasks.some((x) => x.kind === "do" && x.trigger.preset === "autorepin" && x.requestedBy === null && x.trigger.upstream && keyOf(x.trigger.upstream) === keyOf(l.on) && x.state === "done");
      return { item: l.on, source: l.source === "manifest" ? "manifest" : "body", state: st === undefined ? "unknown" : prState(st), pin: l.pin, head: l.source === "manifest" ? l.head : null, atHead: l.source !== "manifest" || l.head === itemHead, repinRan: ran };
    });
    // The same rule as the reader's (src/deps/links.ts): a goal-merge PR that changes a manifest is read in any repo.
    const changes = !depRepos.has(k.repo) && row.goal === "merge" && touchesManifests((files.get(key) ?? []).map((f) => f.path));
    const reads = itemHead !== null && row.kind === "pr" && readsDeps(k.repo, depRepos.has(k.repo), depSlugs, changes);
    const stored = prDeps.get(key);
    const readState = reads ? depsReadState(stored, itemHead!, nowMs) : "read";
    const chain = row.kind === "pr" && row.goal === "merge" && waitsOn.length ? findCycle(waitGraph, k) : null;
    const cycle = chain ? { chain, asks: chain.every((x) => x.repo > k.repo || (x.repo === k.repo && x.number >= k.number)) } : null;
    const named = [...waitsOn.map((l) => l.item), ...neededBy.values(), ...(chain ?? [])];
    const hidden = [...new Set(named.map((x) => x.repo).filter((r) => r !== k.repo && linkRepoRows.get(r)?.visibility?.toLowerCase() !== "public"))];
    return {
      waitsOn, neededBy: [...neededBy.values()], neededByPeople: [...people.values()],
      depsUnread: readState === "due" || readState === "backoff",
      ...(readState === "gave-up" && stored?.fail ? { depsGaveUp: { head: itemHead!, fails: stored.fail.count } } : {}),
      ...(cycle ? { cycle } : {}), ...(hidden.length ? { hidden } : {}),
    };
  };

  for (const { k, question, tasks, effects } of own) {
    const key = keyOf(k), row = rowOf(k);
    const t = tries.get(key) ?? {};
    // The layers this item's tries last failed on, while their health check still fails.
    const infra: Partial<Record<HealthLayer, string>> = {};
    for (const x of Object.values(t)) {
      if (!x) continue;
      const l: HealthLayer | undefined = x.lastFault ? "harness" : x.lastLayer;
      if (!l || !HEALTH_LAYERS.includes(l) || infra[l] !== undefined) continue;
      if (!(await healthy(l))) infra[l] = x.lastEndedAt ?? now;
    }
    const liveTasks = liveOf(live.get(key) ?? []);
    const ownRunners: Record<string, RunnerFacts> = {};
    for (const s of [liveTasks.pushing?.task, ...liveTasks.readOnly.map((x) => x.task), ...row.requests])
      if (s?.requestedBy && s.requestedBy.login !== AUTO_RULE) ownRunners[s.requestedBy.login] ??= ownRunner(snapshot, s.requestedBy.login, k.repo, s.kind, s.scope, { quiet: quiet.has(key) });
    const isRedMain = redHeads.has(key);
    const runner: Partial<Record<TaskKind, RunnerFacts>> = {};
    // A `do` next() starts is the automatic autorepin of a found link (a person's own `do` reads ownRunners).
    for (const kind of MODEL_KINDS) runner[kind] = runnerRoute(snapshot, { row, repo: k.repo, kind, redMain: isRedMain, ...(kind === "do" && AUTOREPIN_TRIGGER.routeAs ? { routeAs: AUTOREPIN_TRIGGER.routeAs } : {}) });
    const paused = pausesOf({ row, repo: k.repo, repoOn: tracked.get(k.repo)?.on ?? false, pipelineOn: cfg.pipelineEnabled, outside: outside.has(key), trips: tripSet, mergeLimit: mergeLimitHit, endsBreaker: endsBreaker(k, isRedMain) });
    const defaultBranch = repoRows.get(k.repo)?.default_branch ?? "";
    const commented = commentStats.get(key)?.newest ?? null;
    const repins: Record<string, RepinFacts> = {};
    for (const r of repinOf.get(key) ?? []) repins[itemId(r.upstream)] ??= { item: r.upstream, ...repinWaits(deps, r, upstreams.get(keyOf(r.upstream))?.state, row.wait) };
    const itemHead = headOfItem(k);
    const linkFacts = linkFactsOf(k, row, tasks, itemHead);
    const pods = podsOf(envs, { active: pool.active, holds: pool.holders.has(key), readyAt: pool.readyAt.get(k.repo) });
    const base = { item: k, row, now, question, live: liveTasks, tries: t, runner, ownRunners, pods, paused, infra, ...(releasedAt !== null && { released: releasedAt }), repins, links: linkFacts, paced: pacedOf(effects) };

    if (row.kind === "issue") {
      const it = issues.get(key);
      if (!it) continue;
      const impl = row.prNumber === null ? undefined : impls.get(keyOf({ repo: k.repo, number: row.prNumber }));
      const facts: IssueFacts = {
        ...base, kind: "issue",
        github: { state: it.state === "OPEN" ? "open" : "closed", author: it.author ?? "", authorActiveAt: commented, defaultBranch, defaultHead: latestMain.get(k.repo)?.head_sha ?? null },
        reviewDone: issueReviewDone(row, tasks),
        review: issueReview(tasks),
        implementationPr: row.prNumber === null || !impl ? null : { number: row.prNumber, state: prState(impl.state) },
        closeRefused: closeRefused(effects, k, row.prNumber),
      };
      out.set(key, facts);
      continue;
    }

    const pr = prs.get(key);
    if (!pr?.item.head_oid) continue;
    const it = pr.item, head = pr.item.head_oid, author = it.author ?? "";
    const edges = ownEdges(made.get(key) ?? [], tasks);
    const stored = checks.get(key);
    const atHead = stored?.head_oid === head ? stored : undefined;
    const approval = approvals.get(headOf(k.repo, k.number, head));
    const { reruns, rerunInFlight, refused: refusedRun } = ciEffects(effects, head, atHead?.fetched_at ?? null);
    const madeHere = made.get(key) ?? [];
    // A head without the build AutoCraft runs has no check at all in a repo with no CI; while that is unread, the build waits.
    const known = noCi.has(k.repo) && row.goal === "merge" && !parseStoredChecks(atHead?.checks).length ? await knownBuildAt(k.repo, head) : false;
    const build = known === "unread" ? UNREAD_BUILD
      : known ? await buildCheckOf(db, { head, builds: builds.get(key) ?? [], effects, made: madeHere, tasks }) : undefined;
    const sum = build ? buildSummary(head, build) : withRerun(ciSummary({
      head, optional: optionalOf(k.repo), noCi: noCi.has(k.repo), approvedRunsPending: !!approval?.approved.length,
      stored: stored ? { head: stored.head_oid, overall: stored.overall, checks: parseStoredChecks(stored.checks) } : null,
    }), rerunInFlight);
    const fails = mainFails.get(key);
    const redMain = isRedMain ? (fails?.state === "read" ? failuresOf(fails.keys) : []) : null;
    const redMainChange = isRedMain ? { branch: it.head_ref ?? "", change: changeOf(it), main: await (mainNows.get(k.repo) ?? mainNows.set(k.repo, mainNow(db, k.repo, nowMs)).get(k.repo)!) } : undefined;
    const fork = forkRuns(approval, head);
    const readAt = reads.get(key) ?? null;
    const accepted = acceptedBy(edges, row.acceptedHead, head, readAt);
    // Check 14 reads it only for fork runs awaiting approval at an accepted head; elsewhere it is not read from git.
    const touchesWorkflows = !accepted || !fork.awaiting ? !accepted && (files.get(key) ?? []).some((f) => f.path.startsWith(".github/"))
      : await workflowsSinceSeen(deps.ownDiffs, { row, head, baseRef: it.base_ref ?? defaultBranch, edges, tasks }, deferred ? (read) => deps.readLater!(`workflows:${keyOf(k)}@${head}`, read) : undefined);
    const ci: CiFacts = {
      ...sum,
      rerunsAtHead: reruns,
      // Logs are read only once every check at the head ended (check 15 waits until then): GitHub serves no log of a run in progress.
      // A repo with no CI has no default-branch failures to compare with: a failed build and test is new.
      noNewFailures: sum.state !== "red" ? true : build ? false : sum.running > 0 ? "unknown" : await noNew(db, k.repo, head, sum.failing, sum.failingChecks, redMain, deps.readHead, deferred ? {
        given: deps.headRead,
        missed: () => deps.readLater!(`logs:${headReadKey(k.repo, head)}`, () => noNew(db, k.repo, head, sum.failing, sum.failingChecks, redMain, deps.readHead)),
      } : {}),
      ...(build ? {} : await triageAt(db, k.repo, sum, (files.get(key) ?? []).map((f) => f.path))),
      fresh: "unknown",
      forkRunsAwaiting: fork.awaiting,
      forkApprovalRefused: refusedRun ?? fork.denied,
      touchesWorkflows,
      seenAt: headSeenAt(head, commits.get(key) ?? [], madeHere, row),
      medianMs: sum.total === 0 && (sum.state === "pending" || sum.state === "unreported") ? await medianOf(k.repo) : null,
      restart: restartAt(effects, head),
      ...(build ? { build } : {}),
    };
    // A red head with new failures may have taken them in with the default branch, or the default branch may fail them now:
    // only where the merge rule can use it.
    if (row.goal === "merge" && !redMain && !build && ci.state === "red" && ci.noNewFailures === false) {
      Object.assign(ci, await fromDefault(db, repoReads, k, head, sum.failing, latestMain.get(k.repo)?.head_sha ?? null, nowMs, deps,
        deferred ? (read) => deps.readLater!(`tested:${keyOf(k)}@${head}`, read) : undefined));
    }
    // Freshness reads git: only where the merge rule can use it.
    if (row.goal === "merge" && defaultBranch && (ci.state === "green" || (ci.state === "red" && ci.noNewFailures === true)))
      ci.fresh = failedAloneHere.has(key) ? false : await freshAt(db, deps, k, head, defaultBranch, latestMain.get(k.repo)?.head_sha ?? null);

    const membership = batches.get(key);
    const car = membership ? below.get(batchRows.get(membership.batchId)?.below_id ?? -1) : undefined;
    const as = runsAs(row);
    const tokenOk = as === null || tokens.get(as) === "ok";
    const perm = as === null ? undefined : perms.get(permKey(as, k.repo));
    const inFlight = row.mergeStarted && row.mergeStarted.head === head && (await mergeCallLive(db, row.mergeStarted)) ? { head, since: row.mergeStarted.at } : null;
    // A missing-token refusal stops counting once the approver has a token again (they signed in since).
    // A CI refusal stops counting once the default branch's head or state moved from the one it was judged against.
    const r = row.mergeRefused && row.mergeRefused.head === head && !(row.mergeRefused.missingToken && tokenOk)
      && (row.mergeRefused.main === undefined || row.mergeRefused.main === mainMark(latestMain.get(k.repo))) ? row.mergeRefused : null;
    const mergeable = atHead?.mergeable ?? it.mergeable;
    const batchRow = membership ? batchRows.get(membership.batchId) : undefined;
    const merge: MergeFacts = {
      batch: membership ? {
        id: membership.batchId, ref: membership.branch, ...(Number(batchRow?.ci_reruns ?? 0) > 0 ? { rerun: true } : {}),
        ...batchCi(batchRow?.pr_number != null ? batchChecks.get(keyOf({ repo: batchRow.repo, number: batchRow.pr_number })) : undefined, batchRow?.commit_sha, optionalOf(k.repo)),
      } : null,
      // Only a car still being worked on is waited for: once it merged or left, the batch's own CI is what the PR waits on.
      behind: car?.pr_number != null && ACTIVE_BATCH.includes(car.state) ? { repo: k.repo, number: car.pr_number } : null,
      mergeable: mergeable === "MERGEABLE" ? "mergeable" : mergeable === "CONFLICTING" ? "conflicting" : "unknown",
      inFlight,
      refused: r ? { reason: r.reason, canClear: r.canClear, at: r.at, missingToken: r.missingToken, ...(r.retryAt ? { retryAt: r.retryAt } : {}), ...(r.stale ? { stale: true } : {}), ...(r.main !== undefined ? { main: r.main } : {}), ...(r.required?.length ? { required: r.required } : {}), ...(r.conflict ? { conflict: r.conflict } : {}) } : null,
      mergeableStuck: stuck.has(key),
      // A permission not yet read counts as kept: the merge's own check refuses it if it is gone.
      approverCanWrite: as === null || !perm || WRITE.has(perm.permission),
      approverToken: tokenOk,
      humanRule: defaultBranch && it.base_ref && it.base_ref !== defaultBranch ? "base-not-default" : r && !r.canClear && !r.missingToken ? "human-review" : null,
      failedAlone: failedAlone.get(key) ?? null,
    };
    const pushedAt = maxIso(...(commits.get(key) ?? []).filter((c) => c.author === author).map((c) => c.first_seen_at ?? c.committed_at));
    const facts: PrFacts = {
      ...base, kind: "pr",
      github: {
        state: prState(it.state), draft: !!(atHead ? atHead.is_draft : it.is_draft), head, base: it.base_ref ?? "", defaultBranch, author,
        authorActiveAt: maxIso(pushedAt, commented), fork: isFork({ repo: k.repo, head_repo: it.head_repo }),
        maintainerCanModify: !!(atHead ? atHead.maintainer_can_modify : it.maintainer_can_modify),
      },
      landing: landingOf(landings.get(key), {
        fork: isFork({ repo: k.repo, head_repo: it.head_repo }), editsOff: !(atHead ? atHead.maintainer_can_modify : it.maintainer_can_modify), app: identity === "app", triesSince: row.triesSince,
      }),
      redMain,
      ...(redMainChange ? { redMainChange } : {}),
      ...(ruleApprovedMerge(row) ? { sensitive: sensitiveCache.get(sensitiveKey(k, head)) ?? "unread" } : {}),
      ci,
      review: reviewFacts(row, head, tasks, edges, readAt),
      merge,
    };
    out.set(key, facts);
  }
  return out;
}

/**
 * Where AutoCraft's merge of the default branch lands for a PR (PrFacts.landing): on AutoCraft's side while a refusal of that merge
 * recorded at the head still holds, or once a conflict resolution was made there for a batch. A workflow refusal holds on a fork
 * while AutoCraft writes as the GitHub App, which GitHub lets push no workflow change to a fork. A refused push holds on a fork
 * that allows no edits by maintainers (`edits-off`), until the mirror says it allows them or the tries were reset after it.
 */
export function landingOf(stored: { refusal: LandingRefusal | null; resolution: Resolution | null } | undefined, b: { fork: boolean; editsOff: boolean; app: boolean; triesSince: string | null }): Landing {
  const r = stored?.refusal ?? null;
  const why = !r || !b.fork ? null
    : r.why === "fork-workflows" ? (b.app ? "fork-workflows" : null)
    : b.editsOff && !(b.triesSince !== null && b.triesSince > r.at) ? "edits-off" : null;
  const resolution = stored?.resolution ?? null;
  if (!why && !resolution) return { to: "branch", why: null, resolution: null };
  return { to: "own-side", why, resolution };
}

/**
 * The rule's answer from the cache, or without a mirrored default head from the step's own read (`freshRead`); outside a
 * transaction a miss is read from git. Inside one a miss is unknown and is reported to `freshMissed`, so no git or network
 * call holds the transaction's locks.
 */
async function freshAt(db: Db, deps: FactsDeps, k: ItemKey, head: string, branch: string, mainHead: string | null): Promise<boolean | "unknown"> {
  const w: FreshWant = { item: k, head, branch, mainHead };
  const known = mainHead ? freshCache.get(freshKey(w)) : deps.freshRead?.find((r) => freshKey(r) === freshKey(w))?.fresh;
  if (known !== undefined) return known;
  if (db.inTransaction()) {
    deps.freshMissed?.(w);
    return "unknown";
  }
  return await readFresh(deps.freshness, w);
}

/**
 * Whether commits a person has not seen change `.github/`: those between the head they saw and `head`, when delta reviews
 * accepted author commits since (the owner approved fork runs only at the head a person saw). Diffs that cannot be read count
 * as touching.
 */
export async function workflowsSinceSeen(read: OwnDiffReader, o: { row: ItemRow; head: string; baseRef: string; edges: readonly OwnEdge[]; tasks: readonly Task[] }, later?: (read: () => Promise<unknown>) => void): Promise<boolean> {
  const { head, baseRef } = o, k = o.row.item;
  const seen = unseenBase(o.row, head, o.edges, o.tasks);
  if (seen === "none") return false;
  if (seen === "unknown" || !baseRef) return true;
  const key = `${keyOf(k)}@${seen.base}@${head}`;
  const known = workflowCache.get(key);
  if (known !== undefined) return known;
  // `later`: not read here (inside a transaction); unread diffs count as touching until the read after the commit lands.
  if (later) {
    later(() => workflowsSinceSeen(read, o));
    return true;
  }
  const r = await read(k.repo, k.number, baseRef, seen.base, head).catch(() => null);
  if (!r?.ok) return true;
  const changed = workflowDiffChanged(r.before, r.after);
  if (workflowCache.size >= FRESH_CACHE_MAX) { const oldest = workflowCache.keys().next().value; if (oldest !== undefined) workflowCache.delete(oldest); }
  workflowCache.set(key, changed);
  return changed;
}

/**
 * Whether `head` is the accepted head or reached from it by AutoCraft's own pushes (I8), for the gate's lease and the
 * reducer's start check. A head under the accepted head does not count: a push from it would drop our own pushes.
 */
export async function headAccepted(db: Db, row: ItemRow, head: string): Promise<boolean> {
  if (row.acceptedHead === null) return false;
  if (row.acceptedHead === head) return true;
  return reachedByOwn(await itemEdges(db, row), row.acceptedHead, head);
}

async function itemEdges(db: Db, row: ItemRow): Promise<OwnEdge[]> {
  const [made, tasks] = await db.together(() => Promise.all([loadMadePushes(db, [row.item]), tasksOf(db, row.item, { limit: 500 })]));
  return ownEdges(made.get(keyOf(row.item)) ?? [], tasks);
}

/**
 * The branch went back under the accepted head: `head` lies under it by our own pushes alone, and the mirror saw `head` move
 * there as someone else's push (a force-push of a stale branch). Returns the heads of the dropped pushes (the accepted head
 * among them), or null when `head` is not under the accepted head.
 */
export async function droppedPushes(db: Db, row: ItemRow, head: string): Promise<string[] | null> {
  if (row.acceptedHead === null || row.acceptedHead === head) return null;
  return pushesBetween(await itemEdges(db, row), head, row.acceptedHead);
}

/** The heads of our own pushes on the way from `base` up to `top` (`top` included, `base` not), or null when `top` is not reached from `base` by them alone. */
export function pushesBetween(edges: readonly OwnEdge[], base: string, top: string): string[] | null {
  if (base === top || !reachedByOwn(edges, base, top)) return null;
  const out = new Set([top]);
  for (const h of out) for (const e of edges) if (e.to === h && e.from !== base && !out.has(e.from) && reachedByOwn(edges, base, e.from)) out.add(e.from);
  return [...out];
}

/**
 * The CI summary at a head, with transient signatures and the no-new-failures reading. Freshness and `touchesWorkflows`
 * need the item's row and git, so loadFacts fills them; here they read `unknown` and false.
 */
export async function ciFacts(db: Db, item: ItemKey, head: string, redMain: FailingTest[] | null, depsIn?: Partial<FactsDeps>): Promise<CiFacts> {
  const read = depsIn?.readHead ?? readHead;
  const [checks, approvals, optionalOf, noCi, effects] = await db.together(() => Promise.all([
    loadChecks(db, [item]), loadRunApprovals(db, [item]), optionalChecksOf(db), reposWithNoCi(db, [item.repo]), effectsOf(db, item),
  ]));
  const stored = checks.get(keyOf(item));
  const approval = approvals.get(headOf(item.repo, item.number, head));
  const { reruns, rerunInFlight, refused } = ciEffects(effects, head, stored?.head_oid === head ? stored.fetched_at : null);
  const sum = withRerun(ciSummary({
    head, optional: optionalOf(item.repo), noCi: noCi.has(item.repo), approvedRunsPending: !!approval?.approved.length,
    stored: stored ? { head: stored.head_oid, overall: stored.overall, checks: parseStoredChecks(stored.checks) } : null,
  }), rerunInFlight);
  const fork = forkRuns(approval, head);
  return {
    ...sum, rerunsAtHead: reruns,
    noNewFailures: sum.state !== "red" ? true : sum.running > 0 ? "unknown" : await noNew(db, item.repo, head, sum.failing, sum.failingChecks, redMain, read),
    fresh: "unknown", forkRunsAwaiting: fork.awaiting, forkApprovalRefused: refused ?? fork.denied, touchesWorkflows: false,
  };
}
