// Core v2 contract: tasks (design 3). Every model step is a task on one primitive, the item session; eight kinds; five
// outcomes; one gate for every push; one retry rule. Types only, plus the constant tables the design fixes.
import type { By, CannotRule, ItemKey, ItemRow, Part, Question } from "../item/contract.ts";
import type { Command } from "../commands/contract.ts";
import type { Db } from "../db/index.ts";
import type { GateDeps } from "./gate.ts";
import type { InputDeps, SessionDeps, TurnAs, TurnReply } from "./session.ts";
import type { UpstreamClones } from "./upstreams.ts";

// ---- kinds (3.3) ----------------------------------------------------------------------------------------------------------

export const TASK_KINDS = ["review", "fix", "ci-fix", "conflict", "update", "implement", "plan", "do"] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

export const REVIEW_SCOPES = ["full", "delta", "final", "post-merge", "issue"] as const;
export type ReviewScope = (typeof REVIEW_SCOPES)[number];
/** A do task pushes when its instructions ask for a change; `ask` and questions run read-only. */
export type DoForm = "push" | "read-only";
export type TaskScope = ReviewScope | DoForm;

/**
 * Whether a kind pushes (design 3.3, column Push): `implement` counts as pushing (it opens a PR); `do` pushes by its form.
 * `TaskSpec.pushes` and tasks.pushes are always `pushesOf(kind, scope)`, never the caller's choice (schema CHECK on tasks).
 */
export const PUSHES: Record<TaskKind, boolean | "by-form"> = {
  review: false, fix: true, "ci-fix": true, conflict: true, update: true, implement: true, plan: false, do: "by-form",
};
export function pushesOf(kind: TaskKind, scope: TaskScope | null): boolean {
  const p = PUSHES[kind];
  return p === "by-form" ? scope === "push" : p;
}

/** The kinds that run without a model: the harness does the work (a clean merge of the default branch). */
export const HARNESS_KINDS: readonly TaskKind[] = ["update"];

/** The push check's scope sentence by kind (design 3.3); a do task's is the maintainer's instructions. */
export const SCOPE_SENTENCES: Partial<Record<TaskKind, string>> = {
  fix: "Fixes parts {parts} and nothing else.",
  "ci-fix": "Makes the failing checks pass without weakening what they test.",
  conflict: "The PR's own change is the same as before the merge.",
  implement: "Implements the issue as planned.",
};

/** What started a task, kept with it (tasks.trigger). */
export type TaskTrigger = {
  /** `fix`: the parts to make. */
  parts?: number[];
  /** `ci-fix`: the failing checks and tests at the head. */
  failingChecks?: string[];
  failingTests?: string[];
  /** `ci-fix`: the commit whose CI the failing checks come from when it is not the task's head (a batch the PR failed alone in). */
  ciAt?: string;
  /** `ci-fix`: the merge batch the PR failed alone in, with its summary (the failure's tail when no check names it). */
  failedBatch?: { id: number; summary: string | null };
  /**
   * `ci-fix` of a red merge train car whose log traced no culprit (`needs-car-fix`), on the car's last PR: the triage session works on
   * the car's `tip` (also `ciAt`), with the car's PRs `prs` (absent on older tasks), judges the failure, and only a clear fix is kept,
   * on AutoCraft's side, for the PR at its head onto `base`, the commit before its merge in the car (car_fixes), which the car builder
   * merges in its place. Nothing is pushed to the PR's branch.
   */
  carFix?: { car: number; tip: string; base: string; prs?: number[] };
  /**
   * `review` post-merge of a PR a merge train car landed with AutoCraft's CI fix of the car: each fix commit with the car tip it
   * was made on, so the review reads the fix's own diff beside the PR's.
   */
  carFixes?: { car: number; tip: string; commit: string }[];
  /** `review` delta: the commits since the accepted head. */
  from?: string;
  /** The review task whose findings a fix makes, or the question an answer came from. */
  taskId?: number;
  questionId?: number;
  /**
   * A task run again with a person's answer (apply.ts taskAgain): the question its earlier run asked, as the model wrote it. The
   * session sees it beside the instruction, which holds only the person's words, so the gate and the push check read only theirs.
   */
  asked?: string;
  /**
   * The words of the recommended option a person's yes chose (Command `chosen`), as the model wrote them. Only the session's prompt
   * and the push check's scope carry them, marked as AutoCraft's; the instruction names only the choice, so the gate never reads
   * them as the person's.
   */
  chose?: string;
  /** `ci-fix` in a repo with no CI: the build task of AutoCraft's build and test whose log is the failure (CiFacts.build). */
  buildTask?: number;
  /** `ci-fix` on the repo's red-main PR: the failure is its task, so it never ends "not the PR's". */
  redMain?: true;
  /** `implement`: the plan task whose plan the implementation follows (IssueFacts.plan). */
  plan?: number;
  /** A preset of `do` (autorepin). */
  preset?: "autorepin";
  /**
   * An autorepin's upstream pull request in a tracked repo and the branch its merge must reach (`via`), set where the task is
   * made: from the command's target, or by next() for a found link. Absent: the target names no tracked repo, or is `off`.
   */
  upstream?: ItemKey;
  via?: string;
  /**
   * A task next() started that runs on the runners opted in to this kind's tasks (My tasks), as if it were one: the automatic
   * autorepin, a `do`, runs as a fix-up (src/runner/core-route.ts). Without it a `do` runs only on its requester's runner.
   */
  routeAs?: Exclude<TaskKind, "do">;
  /**
   * `conflict` of a PR whose landing is on AutoCraft's side (PrFacts.landing): its push target is AutoCraft's own branch
   * (`pushTarget`), and a merge batch merges the PR's head with the resolved tree. Nothing is pushed to the PR's branch.
   */
  batchResolve?: true;
  /**
   * `conflict` with `batchResolve` for a merge train car (`needs-resolution`): the commit the resolution is made onto, the tip of the
   * car's clean PRs, in place of the default branch head. The resolution is kept for that base (resolutions.base).
   */
  base?: string;
  /**
   * `update` next() started after a CI fix found the failure not the PR's (check 17): the default branch's head the mirror read
   * then. One such update runs per PR head and default-branch head.
   */
  notOurs?: { main: string | null };
  /** A person's `update` (a `conflict` task): its key, which the work asked for after it in the same message names (`afterUpdate`). */
  update?: string;
  /**
   * A person's pushing work that came after `update` in the same message: the key of that update (`update`). It starts only on a
   * head that holds the update's merge of the default branch, and is dropped with a reply when the head will not hold it
   * (PrFacts.afterUpdate, src/item/reduce.ts afterUpdateDropped).
   */
  afterUpdate?: string;
  /** The surface and message a `do` reply goes back to. */
  replyTo?: { via: By["via"]; ref?: string };
  /** The event key of the person's command or answer that asked for the task (`read:<message key>` for a message read later): a withdraw of it names it. */
  said?: string;
};

/** The task (or waiting request) was asked for by the person's command, answer or message under the event key `said`; a message read later asks under `read:<said>`. */
export const askedBy = (trigger: Pick<TaskTrigger, "said">, said: string): boolean => trigger.said === said || trigger.said === `read:${said}`;

/** What `next()` or a command asks to start. */
export type TaskSpec = {
  item: ItemKey;
  kind: TaskKind;
  scope: TaskScope | null;
  /**
   * The task may push (or open a PR). One such task is live per item (I10). A person's pushing task meets a live one so:
   * a queued pushing task next() started (requestedBy null) is cancelled and the person's takes its place; behind a running
   * one, or one another person queued, it waits on the row (`ItemRow.requests`) and next() check 5 starts it after.
   * Always `pushesOf(kind, scope)`.
   */
  pushes: boolean;
  instruction: string | null;
  trigger: TaskTrigger;
  /** The person who asked; null when next() started it. A person's do task runs on their own runner outside its limit. */
  requestedBy: By | null;
  headAtStart: string | null;
  /** An existing queued task this spec dispatches, instead of a new row. */
  taskId?: number;
};

export type TaskState = "queued" | "running" | "done" | "cancelled";

// ---- outcomes (3.4) -------------------------------------------------------------------------------------------------------

export const OUTCOMES = ["pushed", "replied", "nothing-to-do", "needs-decision", "failed"] as const;
export type Outcome = (typeof OUTCOMES)[number];

/**
 * What makes a finding block the merge of a PR a maintainer approved (owner, 11-26): it breaks what worked or the build or
 * tests, a security problem, data loss, or the PR does not do what its title and body say.
 */
export const FINDING_CLASSES = ["regression", "security", "data-loss", "off-purpose"] as const;
export type FindingClass = (typeof FINDING_CLASSES)[number];

/**
 * Where a finding says code belongs: in `upstream`, a tracked repo the item's repo depends on, as the repo's guidance says. Its
 * follow-up issue is filed in that repo (`issueIn` "upstream") or in the item's own (`here`), as the guidance says.
 */
export type Placement = { upstream: string; issueIn: "upstream" | "here" };

/**
 * A finding of a review, as the session reports it with its file and line claim. `class`: why it blocks, with `why` in one
 * sentence; absent on a blocking finding the review gave no valid class (a post-merge one is classed after the review,
 * src/task/review/classify.ts) and on every non-blocking one. `unread`: a blocking post-merge finding with no class that Jev
 * and Haiku could not read (an outage, no Task Runner took the call), as opposed to one both read and could not class.
 * `placement`: code the PR adds or changes that belongs upstream; such a finding never blocks.
 */
/** `n`: the number the review's commands name it by, from the first new number its prompt gave and its place in the review's list. */
export type Finding = { title: string; detail: string; blocking: boolean; class?: FindingClass; why?: string; file?: string; line?: number; unread?: true; n?: number; placement?: Placement };
export type FollowUp = { title: string; body: string };

/**
 * One model call of a review variant: its step, lens and area (a number of the plan's areas), model and effort, time, cost (null:
 * none reported), candidates it gave, and why it gave none. `late`: a parallel pass that had not ended when the passes' time
 * bound ran out; its call was withdrawn and `error` says what it was waiting on.
 */
export type PassCall = { step: "specialist" | "integrator"; lens?: string; area?: number; model: string; effort: string; ms: number; cost: number | null; candidates?: number; stopped?: string; error?: string; late?: true };
/** A review variant's run: the variant and its configuration, every call, the totals per step and model, and what the integrator did with the candidates. */
export type ReviewPasses = {
  variant: string; config: unknown; calls: PassCall[];
  /** Under the `auto` plan (src/task/review/plan.ts): its tier, the change's counted size, each area's size and lenses, and what the pass cap changed. */
  plan?: { tier: "small" | "normal" | "large"; lines: number; files: number; areas: { name: string; files: number; lines: number; lenses: string[] }[]; capped?: "lenses" | "areas" };
  /** A pass changed the review's tree, which was put back at the seed commit before the integrator's turn. */
  treeChanged?: true;
  /** Listed candidates the integrator gave no verdict and no finding: shown to staff, never posted. */
  unjudged?: { title: string; file?: string; line?: number }[];
  totals: { step: PassCall["step"]; model: string; calls: number; ms: number; cost: number }[];
  /** Candidates after the merge, those left out of the integrator's list past its limit, and the verdicts it gave. */
  candidates: number; cut: number; rejected: number; unsure: number;
};

export const PLAN_SIZES = ["S", "M", "L", "XL"] as const;
export type PlanSize = (typeof PLAN_SIZES)[number];
/**
 * An issue's implementation plan, as a `plan` task reports it: how to build it, the files to change (path and what), the tests to
 * add or change, the risks and open choices, and the size of the change. The task's head is the default branch head it read.
 */
export type Plan = {
  approach: string;
  files: { path: string; change: string }[];
  tests: { path?: string; change: string }[];
  risks: string[];
  size: PlanSize;
};

/** What a task's session reported, as kept (tasks.result). The harness reads the diff from the pod; claims about it count for nothing. */
export type TaskResult = {
  summary: string;
  /** `replied`: the reply text, posted on the item's conversation and on the surface that asked. */
  reply?: string;
  /** Reviews: findings become parts. */
  findings?: Finding[];
  /** Non-blocking work filed as follow-up issues. */
  followUps?: FollowUp[];
  /**
   * Reviews: changed files the review says it did not read (paths, as the report lists them). The automatic merge rule does not
   * take the head until a later review reads every file; on a PR a person approved they are filed as a follow-up at the merge.
   */
  uncovered?: string[];
  /** `needs-decision`: the one question with its options. */
  question?: { kind: "decision" | "author-work"; text: string; recommendation: Command[]; options: { label: string; commands: Command[] }[] };
  /** Review (goal review, issue review): the recommendation a yes runs. */
  recommendation?: { text: string; commands: Command[] };
  /** Review delta: whether the new commits are accepted. */
  accepted?: boolean;
  /** `pushed`: the parts the push fixed. */
  fixedParts?: number[];
  /** `implement`: the PR it opened. */
  openedPr?: number;
  /** `plan`: the implementation plan. */
  plan?: Plan;
  /** The model the session ran on (`SessionPrompt.model`), for the note line of a reply posted on GitHub. */
  model?: string;
  /** `ci-fix`: the session says the failure is not the PR's. */
  notThePrs?: boolean;
  /**
   * `update`, `conflict` (nothing-to-do), `ci-fix`: this try found that the PR's branch cannot take the default branch's merge from
   * AutoCraft, and recorded it as the head's landing refusal (src/data/landing): the PR goes on through a merge batch. That moves
   * the item on, so the end is no try without progress.
   */
  landing?: { why: "fork-workflows" | "push-denied"; detail: string };
  /**
   * `conflict` whose push target is AutoCraft's own side: the merge of the default branch at `base` that a merge batch takes for the
   * PR's head, also recorded in `resolutions`. Outcome `pushed` (no pushed head of the PR): `commit` is the resolved merge commit
   * (parents head and `base`) on AutoCraft's branch `branch` of `remote` (owner/name) and in AutoCraft's clone. Outcome
   * `nothing-to-do` (kept): `commit` is null, the default branch merged cleanly and the batch merges the head as it is.
   */
  resolution?: { commit: string | null; base: string; remote?: string; branch?: string };
  /**
   * `ci-fix` of a merge train car (TaskTrigger.carFix), outcome `pushed` with no pushed head of the PR: the fix commit on the car's
   * `tip`, on AutoCraft's branch `branch` of `remote` (owner/name) and recorded in car_fixes.
   */
  carFix?: { commit: string; tip: string; remote?: string; branch?: string };
  /**
   * `ci-fix` of a merge train car (TaskTrigger.carFix): the session's verdict on the failure, which the train acts on (failure.ts):
   * `fix` (outcome pushed), `flake`, `culprits` (the car's PRs whose own change causes it) or `unclear`. `ran`: the commands it ran in
   * the workspace to check the failure or the fix, and their outcome; null when it ran none.
   */
  carTriage?: CarTriage;
  /** Review: the owner statements the change goes against, each with the review's one-line reason. Staff only; never posted. */
  conflicts?: StatementConflict[];
  /** Review run as a variant other than the production review (src/task/review/variant.ts): its calls with time and cost. */
  passes?: ReviewPasses;
  /** Outcome `failed` on a decision that could not be read: the question as the model reported it, so the history shows what it asked. */
  unreadQuestion?: unknown;
  /** Outcome `failed` on a person-only blocker (`FailedEnd.cannot`), kept for the reducer's `cannot` question. */
  cannot?: CannotBlock;
  /**
   * `update`, `conflict` on the PR's branch: the default branch's head the branch holds after this try, which it held already
   * (`nothing-to-do`, at the start head) or the pushed merge commit holds (`pushed`).
   */
  mergedDefault?: string;
};

export type Task = {
  id: number;
  item: ItemKey;
  kind: TaskKind;
  scope: TaskScope | null;
  pushes: boolean;
  instruction: string | null;
  trigger: TaskTrigger;
  requestedBy: By | null;
  headAtStart: string | null;
  state: TaskState;
  outcome: Outcome | null;
  result: TaskResult | null;
  pushedHead: string | null;
  tries: number;
  infraFailures: number;
  /** Set by the retry rule's backoff: the task is not claimed before this time (the item waits `backoff`). */
  notBefore: string | null;
  sessionId: number | null;
  createdAt: string;
  endedAt: string | null;
};

// ---- runs and their end (3.4, 3.5) ----------------------------------------------------------------------------------------

/** The layer an infra failure came from, as the layer that raised it classes it: never by message text (design 3.5). */
export const INFRA_LAYERS = ["workspace", "pod", "cluster", "runner", "call", "github", "network", "database", "lint"] as const;
export type InfraLayer = (typeof INFRA_LAYERS)[number];
/**
 * What an infra wait and a health check name: a layer, or `harness`, AutoCraft's own code. That is unhealthy while a run
 * that ended on AutoCraft's own fault (FaultEnd, task_runs.fault) ended after the last release, and the first item step under a
 * new code version releases it (src/runner/core-health.ts).
 */
export type HealthLayer = InfraLayer | "harness";
export const HEALTH_LAYERS: readonly HealthLayer[] = [...INFRA_LAYERS, "harness"];

/**
 * How a run ended: with one of the five outcomes (design 3.4), an infra failure, or AutoCraft's own fault (neither has an
 * outcome or counts as a try). Outcome `failed` is the one encoding of a work failure: it counts as a try and goes to the
 * retry rule. Whose fault a failure was is the run's `fault` (task_runs.fault): `own` for a FaultEnd and a FailedEnd with
 * `own`, none otherwise.
 */
export type OutcomeEnd = { end: "outcome"; outcome: Exclude<Outcome, "failed">; result: TaskResult; pushedHead?: string };
/**
 * A work failure. With `cannot`, the work needs something only a person can do (design 5.2): the reducer asks `cannot` with
 * that rule instead of applying the retry rule, and the run counts as no try. A try ends so when the gate refused a push
 * for a protected path the change needs (rule `protected-file`: the session reports it cannot be done without that file,
 * or the third refusal still names the path), never for a problem the session can fix. With `own`, the failed step was
 * AutoCraft's own and no model's work was judged (the mechanical or dependency check refusing the harness's merge of the
 * default branch, which adds nothing of its own): it counts as a try under the code it failed on, and new code releases it
 * (triesAt).
 */
export type FailedEnd = { end: "outcome"; outcome: "failed"; why: string; result?: TaskResult; cannot?: CannotBlock; own?: true };
/** A person-only blocker found during a task. */
export type CannotBlock = { rule: CannotRule; detail: string };
export type InfraEnd = { end: "infra"; layer: InfraLayer; error: string };
/** How the error of a run whose call its bound Task Runner gave back starts: such a run never counts as an infra failure (retry.ts, data/task). */
export const GIVEN_BACK = "call given back:";
/** The progress limit a model session was stopped at: no progress for SESSION_LIMIT_DEFAULTS.idleMinutes, or the hard cap. */
export type SessionLimit = "idle" | "cap";
/**
 * Why a turn's call ended before its reply without ending the run: the harness used every turn it may take (`turns`), or the
 * Task Runner's harness login had to be renewed (`login`). The run goes on in the same tree in a new harness session with a
 * note of what the cut one did (src/task/session.ts), and counts as no stop.
 */
export type TurnCut = "turns" | "login";
/** Why a helper ended a turn's call before its reply: a progress limit or a cut (remote_calls.stop). */
export type TurnStopLimit = SessionLimit | TurnCut;
/** Cuts of the harness login one task goes on from; the next one is the call's failure. */
export const LOGIN_CUTS_MAX = 3;
/**
 * The try's model session was stopped at its progress limits (design 3.5): neither a work failure nor an infra one. `note`
 * says what the stopped session did (its last text and the files it changed against the seed), for the try that goes on
 * from its workspace. `wentOn`, once the task's next run started: whether that run went on from this stop's workspace
 * (false: the tree or session was gone, and it started at the kind's seed); only stops that went on count toward
 * STOPS_CONTINUED_MAX. `fromStop`: the run that stopped had itself gone on from an earlier stop's workspace.
 */
export type StoppedEnd = { end: "stopped"; limit: SessionLimit; error: string; note: string; wentOn?: boolean; fromStop?: true };
/**
 * AutoCraft's own fault outside any layer (a HarnessFault): no try and no infra failure; the task waits for new code, which
 * releases it (queuedHold, src/runner/core-health.ts).
 */
export type FaultEnd = { end: "fault"; error: string };
/**
 * The PR's diff at `head` could be read from neither GitHub nor git (a review, before its seed): no work try and no layer's
 * failure. The task is tried again after INFRA_BACKOFF_MS and the item's wait names the reason; the DIFF_UNREAD_MAX-th such end
 * at one head asks a person `cannot` (rule `diff-unread`). A new head or an answer starts the count again.
 */
export type UnreadEnd = { end: "unread"; head: string; error: string };
export type RunEnd = OutcomeEnd | FailedEnd | InfraEnd | StoppedEnd | FaultEnd | UnreadEnd;

export type TaskRun = {
  id: number;
  taskId: number;
  try: number;
  runner: { login: string; helper: string | null } | null;
  callId: string | null;
  workspaceId: string | null;
  /** The workspace the run requested, noted before it was ready (absent when none). */
  requestedWorkspaceId?: string | null;
  claimedAt: string;
  endedAt: string | null;
  end: RunEnd | null;
  gate: GateRecord[];
  turns: number;
  /** The costs its turns reported, in USD. */
  cost: number;
  /** Turns that reported no cost (a turn its helper stopped); absent when every turn reported one. */
  costUnreported?: number;
  transcript: string | null;
};

/** The retry rule's answer for a failed run, an infra failure, or a nothing-to-do whose trigger still holds (design 3.5). */
export type RetryDecision =
  | { type: "retry-now"; try: number; note: string }
  /** A progress stop of a task with no stop that went on: the task goes on in the stopped run's session and workspace, as the same try. */
  | { type: "continue" }
  | { type: "backoff"; until: string; infraFailures: number }
  | { type: "infra"; layer: InfraLayer; infraFailures: number }
  | { type: "fault" }
  | { type: "failed-twice"; tries: number; why: string }
  /** A diff read that failed DIFF_UNREAD_MAX times at one head: the task ends and the item asks `cannot`. */
  | { type: "cannot"; block: CannotBlock };

/**
 * Infra retries: infra failures 1, 2 and 3 at one head retry after 1, 5 and 15 minutes (wait backoff); the fourth is wait
 * infra, naming the layer. Effects retry on the same series (design 3.6).
 */
export const INFRA_BACKOFF_MS: readonly number[] = [60_000, 5 * 60_000, 15 * 60_000];
/** The infra failure at one head that finds no retry left and gives wait infra. */
export const INFRA_FAILURES_MAX = INFRA_BACKOFF_MS.length + 1;
/** The diff read at one head that fails for this many runs of a kind in a row asks a person (UnreadEnd). */
export const DIFF_UNREAD_MAX = 3;
/** Two failed work tries of one kind at one head ask failed-twice. */
export const WORK_TRIES_MAX = 2;
/** Progress stops of one task that go on from the workspace; the task's next stop counts as a failed work try. */
export const STOPS_CONTINUED_MAX = 1;
/**
 * The progress limits of a model session's turn, in minutes (settings `session_idle_minutes`, `session_cap_minutes`): the
 * helper stops a turn that shows no progress (no tool call started or finished, no model output; a tool call still open
 * counts as progress) for `idleMinutes`, and any turn at `capMinutes`. Helpers before 1.6.0 keep `fixedMinutes`.
 */
export const SESSION_LIMIT_DEFAULTS = { idleMinutes: 15, capMinutes: 180, fixedMinutes: 60 } as const;

// ---- the gate (3.2) -------------------------------------------------------------------------------------------------------

export const GATE_STEPS = ["lease", "mechanical", "dependencies", "lint", "push-check", "push"] as const;
export type GateStep = (typeof GATE_STEPS)[number];

export type GateProblemCode =
  | "head-moved" | "protected-path" | "symlink" | "binary" | "mode-change" | "allow-attribute" | "test-deleted" | "test-ignored"
  | "giveaway-wording" | "dependency-kind" | "dependency-licence" | "fmt" | "clippy" | "lint-script" | "package-source" | "build-test" | "too-large" | "out-of-scope" | "blocking" | "push-refused" | "push-denied" | "push-workflows"
  | "task-ended" | "item-parked" | "item-closed" | "question-open" | "no-goal" | "head-not-accepted";
export type GateProblem = { step: GateStep; code: GateProblemCode; path?: string; line?: number; detail: string };

/**
 * A dependency licence lookup that could not run. `tooLarge`: the change is over the build layer's patch limit, a problem of the
 * change the session can make smaller (`too-large`), not a failure of the lookup itself.
 */
export type LicenceFailure = { failed: string; tooLarge?: true };

/** One gate pass. A refusal names every problem found up to the step that refused. */
export type GateResult =
  /** `pr`: the pull request the push opened (an `implement` task's own branch). */
  | { pass: true; head: string; pr?: number; steps: { step: GateStep; ok: true }[] }
  /** `cannot`: a step found what only a person can change (the repository's own package sources); the try ends asking. */
  | { pass: false; step: GateStep; problems: GateProblem[]; infra?: { layer: InfraLayer; error: string }; cannot?: CannotBlock };

/**
 * GitHub refusing a gate's push for good (`push-denied`; `push-workflows`: a workflow change on a fork, which GitHub lets no app
 * push): what it said, and whether it was the workflow refusal. Null for a pass or any other refusal.
 */
export function deniedPush(g: GateResult): { detail: string; workflows: boolean } | null {
  if (g.pass || g.step !== "push") return null;
  const denied = g.problems.filter((p) => p.code === "push-denied" || p.code === "push-workflows");
  return denied.length ? { detail: denied.map((p) => p.detail).join("; "), workflows: denied.some((p) => p.code === "push-workflows") } : null;
}

/** A gate pass as kept on its run (task_runs.gate). */
/** `commit`: the commit the pass judged (`GateInput.commit`), so a later try can find the change whose push or PR failed. */
export type GateRecord = { at: string; turn: number; result: GateResult; commit?: string };

/** A refusal at steps 2–5 goes back to the session at most twice per try; the third ends the try as failed. */
export const GATE_REFUSALS_MAX = 2;

/** What the gate needs from a task to judge its diff. */
export type GateInput = {
  task: Task;
  repo: string;
  /** The head the task started from (the lease), or the default-branch commit an issue's session was seeded at, and the commit the session made on it. */
  base: string;
  commit: string;
  /**
   * A merge's parents besides `base`: the default-branch commit of an update or conflict merge, or of the merge a ci-fix
   * session is seeded at (KindModule.seed). The gate's comparisons
   * of the base with the commit flag only what differs from every parent, so what a parent already has passes.
   */
  parents?: string[];
  /** The changed files with their diff, read from the pod by the harness. */
  /**
   * `mode`: set only when the change gives the file a mode other than it had (git's `new mode`, or `new file mode` of an
   * added file); absent otherwise. The gate refuses every reported mode except a new plain file's 100644.
   */
  diff: { path: string; status: "added" | "modified" | "deleted" | "renamed"; from?: string; mode?: string; binary?: boolean; symlink?: boolean; patch: string }[];
  scopeSentence: string;
  /** The quiet security PR form: no giveaway wording. */
  quiet?: boolean;
};

// ---- the item session (3.1) -----------------------------------------------------------------------------------------------

export type SessionForm = DoForm;
export type SessionState = "live" | "ended";
export type ItemSession = {
  id: number;
  item: ItemKey;
  form: SessionForm;
  workspaceId: string | null;
  head: string | null;
  lastCallId: string | null;
  state: SessionState;
  turns: number;
  cost: number;
  startedAt: string;
  endedAt: string | null;
};

/** What the harness places in the session for one task (design 3.1 inputs). */
/** An owner statement a review says the change goes against: the statement as the prompt showed it, and the review's reason. */
export type StatementConflict = { statement: string; reason: string };

/**
 * One entry of an item's discussion as a session sees it: a comment (no `kind`), a formal review with its state, a review thread
 * with where it sits and its latest replies, or a note of what was left out. `maintainer`: written by a maintainer of the repo
 * other than the item's author.
 */
export type DiscussionEntry = {
  author: string; at: string; body: string;
  kind?: "comment" | "review" | "thread" | "note";
  state?: string;
  path?: string;
  line?: number | null;
  outdated?: boolean;
  replies?: { author: string; body: string }[];
  maintainer?: boolean;
};

/** Who started the item and who approved its merge, as a task's prompt states them. */
export type ItemStanding = Pick<ItemRow, "goal" | "started" | "approved">;

export type SessionInput = {
  task: Task;
  /** Title, body and the discussion of the item. */
  item: { title: string; body: string; comments: DiscussionEntry[] };
  /** The item's start and merge approval; absent when the item has no row. */
  standing?: ItemStanding | null;
  diff: string | null;
  /** The failing jobs' logs, as file paths inside the pod. */
  ciLogs: { check: string; path: string }[];
  instruction: string;
  parts: Part[];
  ownerStatements: string[];
  /** For a resumed session: what the earlier tasks did. */
  earlier: string | null;
  /** An open question the task should know of. */
  question?: Question | null;
  /** The kind's own context (`KindModule.context`); null when the kind has none. */
  context: KindContext | null;
  /** Whether the session's calls get the repo's reference documentation tools. */
  reference?: boolean;
  /** The workspace's clones of the tracked repos the item's repo depends on; absent when it depends on none or the try resumed. */
  upstreams?: UpstreamClones;
};

/** A public text of a report that the posted-text lint refused: where it is in the report, the text, and why. */
export type TextProblem = { field: string; message: string; text: string };

/**
 * What a kind reads for its prompt beyond the item: text for the prompt, files placed under `/work/inputs`, and a diff that
 * takes the place of the PR's own diff when present (a delta review's, a post-merge review's).
 */
export type KindContext = {
  text: string | null; files: { path: string; text: string }[]; diff?: string | null;
  /** A review's: the tracked repos the item's repo depends on, listed when the repo has guidance (placement findings name one). */
  upstreams?: string[];
  /** An implementation's: the maintainer who approved the plan it follows (src/task/kinds/plan.ts planApprover); null: AutoCraft's own plan. */
  planApprovedBy?: string | null;
};

/** A task kind: a prompt, a seed and a scope sentence (design 3.3), plus how its report becomes an outcome. */
export type KindModule = {
  kind: TaskKind;
  /**
   * The tree the workspace starts from. `parents`: a merge commit seed's parents besides the task's head, which the gate's
   * input carries (GateInput.parents). `upstreams`: the workspace also gets read-only clones of the tracked repos the item's
   * repo depends on (src/task/upstreams.ts).
   */
  seed(task: Task): { at: "head" | "merge-commit" | "default-head"; ref: string | null; parents?: string[]; upstreams?: true };
  /** The instruction the session gets. */
  prompt(input: SessionInput): string;
  scopeSentence(task: Task): string | null;
  /** The run's end from the session's report and the harness's own reading of the pod; `input`: the try's inputs, when a session ran. */
  end(task: Task, report: SessionReport, input?: SessionInput): RunEnd;
  /** Reads what the prompt needs before the seed (runTask calls it first, with the session's inputs): a `task` replaces the one run, an `end` is the run's end. */
  beforeRun?(db: Db, task: Task, inputs: InputDeps): Promise<{ task: Task } | { end: RunEnd }>;
  /** The kind's context for its prompt (sessionInput calls it). */
  context?(db: Db, task: Task): Promise<KindContext>;
  /**
   * The lint of the texts a report would post: problems go back to the session as one fix turn (`stage` first), and what the fix
   * turn left (`stage` fix) is removed with `strip`.
   */
  lint?(db: Db, task: Task, report: SessionReport, o: { stage: "first" | "fix"; statements: string[]; login: string | null }): Promise<TextProblem[]>;
  /** The report without the texts of `problems`. */
  strip?(report: SessionReport, problems: TextProblem[]): SessionReport;
  /** The kind's own run when it is more than a seed and a prompt (`update`, `conflict`); the task step dispatches `run ?? runTask`. */
  run?(db: Db, task: Task, run: TaskRun, deps: { session: SessionDeps; gate: GateDeps }): Promise<RunEnd>;
  /**
   * Turns a try makes in its workspace before its turn loop (a review variant's specialist passes). A plan gives the loop's
   * first prompt, the kind whose end reads its report, the prompt its turns run with (`as`) and what to tell of each of them
   * (`onTurn`), and what it adds to the loop's end (`finish`); an end is the run's end; null runs the kind's own prompt. A try a
   * restart cut off, or a run going on from a stop, calls it again only when the run kept a record (PassContext.saved).
   */
  passes?(db: Db, c: PassContext): Promise<PassPlan | null>;
};

/**
 * What a kind's passes get: the try's task and inputs, more input files placed under /work/inputs (`place`), and one turn in its
 * workspace, a fresh harness session unless `resume` names an earlier pass call. The turn is counted on the run and the session
 * but is not the run's call; a turn with a `key` has its call noted on the run's passes record under that key as soon as it is
 * queued. A try a restart cut off takes a keyed turn's earlier call instead of asking again: its reply when the call is open,
 * the report asked again of its harness session when the reply was read; only a key with no call, or one whose call ended, asks
 * afresh. `ms`: the turn's time. A `sibling` turn is a read-only call beside other siblings in the workspace, routed to any
 * runner that takes the task (src/task/session.ts). `saved`: the plan state `save` kept on the run, which a try a restart cut
 * off or a run going on from a progress stop gets back (null for a fresh try): the kind rebuilds its plan from it.
 */
export type PassContext = {
  task: Task; input: SessionInput;
  place(files: { path: string; text: string }[]): Promise<void>;
  turn(prompt: string, as: TurnAs, resume?: string | null, o?: { sibling?: boolean; key?: string }): Promise<TurnReply & { ms: number }>;
  saved: unknown;
  save(state: unknown): Promise<void>;
  /**
   * Whether a pass changed the tree. Before the plan's loop the session puts the tree back at the seed commit and places the
   * inputs again (the try's and those `place` added), once per try whose passes ran; the record keeps what it found.
   */
  treeChanged(): boolean;
  /**
   * What the keyed pass `key` is stuck on, in words, for a pass cut at the passes' time bound: how long its call has waited in
   * the queue for its Task Runner, or its last workspace tool call and how long that has been open, or how long it has made
   * no tool call. Null when the key has no call.
   */
  stalled(key: string): Promise<string | null>;
  /**
   * Withdraws the open calls of the keyed passes `keys` with `reason`, so their turns end (the call fails) and their
   * workspace calls are refused or killed.
   */
  withdraw(keys: readonly string[], reason: string): Promise<void>;
};
/** `as` absent: the plan's turns run with the task's own prompt, model and effort. */
export type PassPlan = { prompt: string; kind: KindModule; as?: TurnAs; onTurn?(reply: TurnReply, ms: number): void | Promise<void>; finish?(end: RunEnd): RunEnd } | { end: RunEnd };
/**
 * A run's passes as task_runs.pass_record keeps them: the kind's plan state (PassContext.save); each keyed pass's latest call
 * with the Task Runner login and model a sibling was routed to; and whether the tree was put back at the seed after the passes
 * (`restored`), and found changed.
 */
export type PassRecord = { plan: unknown; calls: Record<string, { call: string; login?: string; model?: string }>; restored?: true; treeChanged?: true };

/** The report a session returns (design 3.1). */
/** A car triage session's verdict (TaskResult.carTriage). */
export type CarTriage = { verdict: "fix" | "flake" | "culprits" | "unclear"; culprits: number[]; why: string; ran: string | null };

export type SessionReport = { outcome: Outcome; summary: string; reply?: string; findings?: Finding[]; followUps?: FollowUp[]; question?: TaskResult["question"]; recommendation?: TaskResult["recommendation"]; accepted?: boolean; notThePrs?: boolean; cannot?: CannotBlock; car?: unknown };
