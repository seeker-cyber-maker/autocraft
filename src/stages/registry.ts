// The pipeline's stages in one place: runner steps, lanes, limits, models and prompts. Plain data with type-only imports,
// so the dashboard bundle and the runner both load it. No Node imports, no prompt texts. What an item waits for is the
// item core's (src/item/contract.ts WAIT_TABLE); the support steps here retry on the runner's own failure backoff.
import { CI_REPORT_MIN_MS, INBOX_LEASE_MS, INFRA_RECHECK_MS, UPSTREAM_POLL_MS } from "../item/contract.ts";
import { RATE_LIMIT_RETRY_MS } from "../effects/contract.ts";
import { INFRA_BACKOFF_MS } from "../task/contract.ts";
import { SOON_RETRY_MIN, TRANSIENT_BACKOFF_MIN, UNCLEAR_BACKOFF_MIN } from "../merge/retry.ts";

/** Why a frozen feature's steps and commands refuse: the item core replaced the machinery they ran on. */
export const OFF = {
  security: "security scans and fixes are off until they are rebuilt on the new core",
  nightly: "the nightly checks are off until they are rebuilt on the new core",
  areas: "areas are off until they are rebuilt on the new core",
  eval: "self-evaluation is off until it is rebuilt on the new core",
} as const;

export type StageId = "synced" | "classify" | "priority" | "dupes" | "labels" | "core" | "status" | "checks";

export type StageDef = {
  id: StageId;
  title: string;
  /** Position in the pipeline, from 1. */
  order: number;
  /** Stage number stored in agent_runs.stage. */
  runStage: number;
  /** The "## " heading of the stage's section in docs/pipeline.md. */
  docSection: string;
  /** Plain words, for the README table. */
  description: string;
  /** auto: runs on its own; steps: runner steps. */
  mode: "auto" | "steps";
  /** Runner steps the stage owns. label: the name in the daily limits table, for steps with a limit. limit: default items per day when no row exists (null: limited by setting only, absent: not limited). seeded: the value src/schema.sql inserts into a new database. */
  steps: { name: string; maxMin: number; label?: string; limit?: number | null; seeded?: number; zeroOnly?: boolean }[];
  /** Autopilot lanes. order is the lane's place in the autopilot's pass. */
  lanes: { name: string; steps: string[]; order: number }[];
  models: { model: "jev" | "haiku" | "sonnet" | "opus" | "local"; use: string; remark?: string }[];
  promptIds: string[];
  /** The `stage` label of the stage's prompts: equal, or followed by " (...)". */
  promptStage: string;
  writes: { what: string; approval?: "label" | "comment" | "push" | "fix" | "merge" | "ci" | "main-fix" | "status" }[];
  /** What stops for a person, or null. */
  person: string | null;
  /** Present while the stage is switched off: why. Its steps refuse, and My tasks does not offer it. */
  off?: string;
};

export const STAGES: StageDef[] = [
  {
    id: "synced", title: "Synced", order: 1, runStage: 1, docSection: "Sync", mode: "auto",
    description: "Mirrors every issue, PR and comment of the tracked repos into the local database, from GitHub App webhooks within seconds and from a backstop poll, reads the CI state of each default branch every 2 minutes, and makes a vector of each item's title and body for similar-item search.",
    steps: [{ name: "embed", maxMin: 60, label: "Embed", limit: null }, { name: "main-ci", maxMin: 10 }],
    lanes: [{ name: "embed", steps: ["embed"], order: 3 }],
    models: [{ model: "local", use: "Embeds each item's title and body" }],
    promptIds: [], promptStage: "Synced",
    writes: [],
    person: null,
  },
  {
    id: "classify", title: "Classify", order: 2, runStage: 2, docSection: "Classify", mode: "steps",
    description: "Gives each open item one type label and two flags (security, needs decision). Jev goes first and Haiku gives a second opinion where Jev is unsure. The classification feeds the automatic merge rule.",
    steps: [{ name: "classify-new", maxMin: 20, label: "Classify", limit: null }, { name: "classify-all", maxMin: 120 }, { name: "areas-propose", maxMin: 30 }, { name: "areas-suggest", maxMin: 30 }, { name: "areas-rescan", maxMin: 30 }],
    lanes: [{ name: "classify", steps: ["classify-new"], order: 0 }],
    models: [
      { model: "jev", use: "Classifies every item first", remark: "Reports how sure it is; at 90 % or more it matched maintainers' labels 98 % of the time" },
      { model: "haiku", use: "Second opinion where Jev is unsure", remark: "Does every item while Jev is unavailable" },
      { model: "sonnet", use: "Area suggestions" },
      { model: "opus", use: "Proposes area lists" },
    ],
    promptIds: ["classify.jev", "classify.haiku", "areas.jev", "areas.haiku", "areas.propose", "areas.suggest"], promptStage: "Classify",
    writes: [],
    person: null,
  },
  {
    id: "priority", title: "Priority", order: 3, runStage: 2, docSection: "Priority", mode: "steps",
    description: "Gives each open item a level from P0 to P4, then orders the merge queue and the waiting tasks by a work rank.",
    steps: [{ name: "prioritize", maxMin: 30, label: "Priority", limit: null }, { name: "rank", maxMin: 10 }],
    lanes: [{ name: "priority", steps: ["prioritize"], order: 1 }, { name: "rank", steps: ["rank"], order: 2 }],
    models: [{ model: "jev", use: "Picks the level" }, { model: "haiku", use: "Decides where Jev is unsure" }],
    promptIds: ["priority.jev", "priority.haiku"], promptStage: "Priority",
    writes: [],
    person: null,
  },
  {
    id: "dupes", title: "Duplicates", order: 4, runStage: 3, docSection: "Duplicates", mode: "steps",
    description: "Finds items that describe the same bug or request as another open item, or one closed in the last year, and compares each group. A duplicate is a signal on the items; it closes nothing and never holds a started item.",
    steps: [{ name: "dupes", maxMin: 10, label: "Duplicates", limit: null }, { name: "dupes-compare", maxMin: 50, label: "Compare duplicate groups", limit: 200 }],
    lanes: [{ name: "dupes", steps: ["dupes"], order: 4 }, { name: "dupes-compare", steps: ["dupes-compare"], order: 5 }],
    models: [
      { model: "jev", use: "Judges each candidate pair first" },
      { model: "haiku", use: "Settles pairs Jev is unsure of" },
      { model: "opus", use: "Compares each group of pull requests" },
      { model: "sonnet", use: "Compares each group of issues" },
    ],
    promptIds: ["dupes.jev", "dupes.haiku", "dupes.compare-prs.opus", "dupes.compare-issues.sonnet"], promptStage: "Duplicates",
    writes: [],
    person: null,
  },
  {
    id: "labels", title: "Labels", order: 5, runStage: 4, docSection: "Label", mode: "steps",
    description: "Writes each settled type label and flag to GitHub in repos whose switch is on. A label a person set is never changed.",
    steps: [{ name: "labels-ensure", maxMin: 10 }, { name: "labels-apply", maxMin: 30, label: "Label", limit: null }],
    lanes: [{ name: "labels", steps: ["labels-apply"], order: 6 }],
    models: [],
    promptIds: [], promptStage: "Label",
    writes: [{ what: "Type and flag labels", approval: "label" }],
    person: "Automatic work on, or a person's start",
  },
  {
    id: "core", title: "Item work", order: 6, runStage: 6, docSection: "Item work", mode: "steps",
    description: "Carries every item a maintainer started or approved, and every item the automatic merge rule takes, through to merge: one state per item, tasks (review, fix, CI fix, conflict, update, implement, free-form requests) in a workspace session on the item's own branch, one gate for every push, and the merge queue. It stops only for a hard blocker, with one question to the repo's maintainers.",
    steps: [{ name: "item", maxMin: 10 }, { name: "task", maxMin: 60 }, { name: "effects", maxMin: 15 }, { name: "sweep", maxMin: 15 }, { name: "read", maxMin: 10 }, { name: "workspace-try", maxMin: 160 }],
    lanes: [],
    models: [
      { model: "opus", use: "Reviews, fixes and implements in the item's workspace session", remark: "Every claim of a review needs path:line" },
      { model: "sonnet", use: "Fixes, CI fixes and conflict merges in the item's workspace session" },
      { model: "haiku", use: "Reads a free-form answer or command where Jev is unsure" },
      { model: "jev", use: "Reads free-form answers and commands first" },
    ],
    promptIds: [
      "item.session", "task.review.full", "task.review.delta", "task.review.final", "task.review.post-merge", "task.review.issue",
      "task.fix", "task.ci-fix", "task.conflict", "task.implement", "task.do", "interactive.ask", "task.push-check",
    ],
    promptStage: "Item work",
    writes: [
      { what: "Push to the PR branch, through the gate", approval: "push" },
      { what: "Branch and pull request of an implementation", approval: "fix" },
      { what: "Merge, directly when its CI is fresh or in a batch", approval: "merge" },
      { what: "Approval of held workflow runs, and reruns of failed CI jobs", approval: "ci" },
      { what: "Review comment, follow-up issue, question to the author or the maintainers", approval: "comment" },
    ],
    person: "Hard blockers only: scope, author work nobody approved, a step failing twice",
  },
  {
    id: "status", title: "Status comments", order: 7, runStage: 6, docSection: "Status comments", mode: "steps",
    description: "Keeps one status comment per pull request up to date with its state line, in repos that are on and on every item a person started or approved. The item work's effects step writes it.",
    steps: [],
    lanes: [],
    models: [],
    promptIds: [], promptStage: "Status comments",
    writes: [{ what: "One status comment per PR, edited in place", approval: "status" }],
    person: null,
  },
  {
    id: "checks", title: "Nightly checks and self-evaluation", order: 8, runStage: 8, docSection: "Nightly checks and self-evaluation", mode: "steps",
    description: "The nightly checks and the hourly self-evaluation are off with the new core; an operator can still request one by hand. They are rebuilt on the new core later.",
    steps: [{ name: "nightly", maxMin: 10, label: "Nightly checks" }, { name: "eval", maxMin: 90 }],
    lanes: [],
    models: [{ model: "opus", use: "Investigates self-evaluation causes", remark: "Reads the eval repo's code; every claim needs path:line" }],
    promptIds: ["eval.investigate"], promptStage: "Self-evaluation",
    writes: [{ what: "Self-evaluation issue or comment on the eval repo (setting eval_repo)" }],
    person: null,
    off: `${OFF.nightly}; ${OFF.eval}`,
  },
];

/**
 * Floor of the longest run of a job of a step, in minutes (StageDef.steps[].maxMin): about twice the longest realistic job.
 * The runner's deadline is the larger of this and the bound the code allows (src/runner/deadlines.ts: model calls and lint
 * rounds times the job's items); it stops a job past it and fails it. A step with no registry entry (the security steps) gets
 * DEFAULT_STEP_MAX_MIN.
 */
export const DEFAULT_STEP_MAX_MIN = 60;
export function stepMaxMin(step: string): number {
  for (const s of STAGES) for (const x of s.steps) if (x.name === step) return x.maxMin;
  return DEFAULT_STEP_MAX_MIN;
}

export function stageById(id: StageId): StageDef {
  const s = STAGES.find((x) => x.id === id);
  if (!s) throw new Error(`unknown stage ${id}`);
  return s;
}

/** The stage that owns a runner step. */
export function stageOfStep(step: string): StageDef | undefined {
  return STAGES.find((s) => s.steps.some((x) => x.name === step));
}

export function stagesInOrder(): StageDef[] {
  return [...STAGES].sort((a, b) => a.order - b.order);
}

/** Every autopilot lane with its stage, in the autopilot's order. */
export function lanesInOrder(): { name: string; steps: string[]; order: number; stage: StageId }[] {
  return STAGES.flatMap((s) => s.lanes.map((l) => ({ ...l, stage: s.id }))).sort((a, b) => a.order - b.order);
}

/** Steps that have a daily limit setting. */
export function limitSteps(): string[] {
  return STAGES.flatMap((s) => s.steps.filter((x) => x.limit !== undefined).map((x) => x.name));
}

/** Default items per day of the steps that have one. */
export function defaultPerDay(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of STAGES) for (const x of s.steps) if (typeof x.limit === "number") out[x.name] = x.limit;
  return out;
}

/** Steps whose limit may only be none or 0. */
export function zeroOnlySteps(): string[] {
  return STAGES.flatMap((s) => s.steps.filter((x) => x.zeroOnly).map((x) => x.name));
}

/**
 * The core's timers: every time-based wait outside the item waits of WAIT_TABLE (src/item/contract.ts). Each one is
 * registered here with its period; src/runner/core-schedule.ts and src/item/sweep.ts hold the same values as constants (a test
 * keeps them equal), and `pnpm docs` prints this table under the wait kinds.
 */
/**
 * A red batch with no PR traced waits for its CI runs to finish before its one rerun, at most this long from its first red reading (then
 * the runs that finished are rerun and the others left out), and after the rerun at most this long for new results before it splits.
 */
export const BATCH_RERUN_WAIT_MS = 45 * 60_000;

export type CoreTimer = { name: string; why: string; everyMs: number | readonly number[]; showsAs: string };
export const CORE_TIMERS: CoreTimer[] = [
  { name: "Merge queue poll", why: "A merge queue or batch waits on CI or mergeable state, which move outside AutoCraft; the effects job polls them", everyMs: 60_000, showsAs: "The item's `ci` or `github` wait" },
  { name: "CI read", why: "The checks of a PR with a goal change on GitHub; the effects job reads them when none are stored at its head, and at most once a period while the mirror's CI state differs from the stored one, the item waits `ci` on its head, or GitHub has not computed its mergeable state", everyMs: 60_000, showsAs: "The item's `ci` or `github` wait" },
  { name: "Batch rerun wait", why: "A red batch with no PR traced waits for its CI runs to finish before its one rerun of the failed runs, at most this long from its first red reading; then the finished failed runs are rerun and runs still going are left out. After the rerun it waits at most this long for new results, then splits", everyMs: BATCH_RERUN_WAIT_MS, showsAs: "The batch's summary; the item's `ci` wait on the batch" },
  { name: "Sweep", why: "The sweep re-reads every non-terminal item against GitHub and the mirror, and sends the overdue notices", everyMs: 10 * 60_000, showsAs: "Health check `core`" },
  { name: "Runner stale check", why: "A Task Runner that stops reporting sends nothing: each minute the runner maintenance finds the runners whose last status went stale since its last pass and re-checks the items waiting on their login", everyMs: 60_000, showsAs: "The item's `runner` wait (offline since …)" },
  { name: "Infra re-check", why: "A task waiting on an unhealthy layer is checked again after each period at the layer's health check", everyMs: INFRA_RECHECK_MS, showsAs: "The item's `infra` wait" },
  { name: "Upstream poll", why: "An autorepin's upstream PR merged and its commit must reach a `via` branch, or the mirror does not have it: no event marks either, so the item step reads GitHub at the wait's start and after each period", everyMs: UPSTREAM_POLL_MS, showsAs: "The item's `github` wait (upstream)" },
  { name: "CI report bound", why: "No check reported at a PR's head: at twice the repo's median CI time (at least 30 minutes) after the head was seen the item step restarts the head's workflow runs once, and at the same bound after the restart (or with no run to restart) it asks the approver `cannot` (CI never started); a yes restarts the runs once more", everyMs: CI_REPORT_MIN_MS, showsAs: "The item's `ci` wait; then its `cannot` question (ci-silent)" },
  { name: "Merge retry", why: "A merge refused for a reason no event on the item clears is tried again after a period: GitHub's state not computed yet, a failed read or no room in the day's limit (the first), a refusal that says nothing yet (the second series, growing at each one in a row; past it the item waits `github` on the refusal), a failure of GitHub or the network (the third series, growing at each one in a row)", everyMs: [SOON_RETRY_MIN, ...UNCLEAR_BACKOFF_MIN, ...TRANSIENT_BACKOFF_MIN].map((m) => m * 60_000), showsAs: "The item's `backoff` wait" },
  { name: "GitHub limit retry", why: "A write GitHub's write budget held back is sent again when the budget frees (the time GitHub's pacing names); one its rate limit refused, after each period. Neither counts as a failed try; the item waits `github` on the limit until a held write goes through", everyMs: RATE_LIMIT_RETRY_MS, showsAs: "The item's `github` wait (rate limit or budget)" },
  { name: "Event inbox", why: "An event a write transaction stored and its commit did not apply (a crash, a failed reduce) is applied by the item step after this period, then on the effect retry series; past the series it waits for new code", everyMs: INBOX_LEASE_MS, showsAs: "Job log of the item step" },
  { name: "Effect retry series", why: "A write that failed is retried after each period in turn; the next failure after the last is final and health lists it", everyMs: INFRA_BACKOFF_MS, showsAs: "History line; health check `core`" },
];
