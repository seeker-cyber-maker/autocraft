// Core v2 contract: the item state machine (design 2, 5, 6, 8.3). One row per open item holds one of 7 states; `next(facts)`
// derives the next step from the facts; the reducer applies one event at a time. Types only, plus the constant tables
// the design fixes. Every track codes against these shapes; a change goes through core-v2/contract-requests.md.
import type { Command } from "../commands/contract.ts";
import type { FindingClass, HealthLayer, InfraLayer, Placement, ReviewScope, Task, TaskKind, TaskSpec } from "../task/contract.ts";
import type { Effect } from "../effects/contract.ts";
import type { BatchChange, MergeCall, MergeEvent } from "../merge/adapter.ts";

// ---- identity ------------------------------------------------------------------------------------------------------------

export type ItemKind = "pr" | "issue";
export type ItemKey = { repo: string; number: number };
/** `<repo>#<n>`: an item's map key, and the ref of a wait on it. */
export type ItemId = `${string}#${number}`;
export const itemId = (k: ItemKey): ItemId => `${k.repo}#${k.number}`;
/**
 * The key of the close of the red-main PR `pr` once the default branch is green at `main`: the `main-ci` event's close and the
 * item's own close of a PR that carries no change share it, so a green head closes the PR once.
 */
export const redMainCloseKey = (pr: ItemKey, main: string): string => `red-main:close:${itemId(pr)}@${main}`;
/** Where a person acted. */
export type Surface = "github" | "discord" | "agent" | "dashboard" | "cli";
/** Where an intent came from: a person on a surface, the automatic merge rule, the Fix red main approval, or the cut-over. */
export type Via = Surface | "auto" | "red-main" | "migration";
/** Who did something, when and where. `login` is a GitHub login, or AUTO_RULE for the automatic merge rule. */
export type By = { login: string; at: string; via: Via };

/** The approver and starter of rows the automatic merge rule took up. No GitHub login has a space, so it is nobody's. */
export const AUTO_RULE = "automatic merge rule";

export const WEIGHT_MIN = 1;
export const WEIGHT_MAX = 10;
export const WEIGHT_DEFAULT = 5;
export const WEIGHT_WORDS = { urgent: 10, high: 8, low: 2 } as const;

// ---- states (2.2) ---------------------------------------------------------------------------------------------------------

export const STATES = ["idle", "working", "waiting", "asking", "parked", "merged", "closed"] as const;
export type State = (typeof STATES)[number];
export const TERMINAL_STATES: readonly State[] = ["merged", "closed"];
/**
 * The states the sweep re-runs (design 2.6): not idle, parked or terminal. Invariants I2–I5 hold for open items only: a
 * post-merge review (design 4.5) runs on a `merged` row, and a task on a terminal row never changes its state.
 */
export const SWEPT_STATES: readonly State[] = ["working", "waiting", "asking"];

/** What a person asked for. `null` on the row is none. */
export type Goal = "review" | "merge" | "implement";

export type ParkedKind = "hold" | "backlog";
export type Parked = { kind: ParkedKind; by: string; at: string };

// ---- parts (2.1) ----------------------------------------------------------------------------------------------------------

/**
 * A numbered finding or change. `planned`: to be made before the item goes on (a blocking finding of an approved item, a
 * finding the full review of an approved item recommends fixing, a person's `fix <n>`, or a yes to a recommendation that names
 * it). `listed`: found, not planned; on an approved item it is filed as a follow-up issue at the merge and never holds it.
 * `dropped`: a person dropped it. `fixed`: a push made it.
 */
export type PartState = "planned" | "listed" | "dropped" | "fixed";
export type Part = {
  /** From 1, in the order the review or the person listed it; never reused on the item. */
  n: number;
  title: string;
  detail?: string;
  source: "review" | "person" | "implement";
  /** Blocks the merge: regression, security, data loss, or the PR does not do what it says (owner, 11-26). */
  blocking: boolean;
  /** Why it blocks, as the review classed it. */
  class?: FindingClass;
  /** Where the finding points (the review's file and line claim). */
  file?: string;
  line?: number;
  /** The task whose result listed it. */
  taskId?: number;
  state: PartState;
  droppedBy?: string;
  droppedAt?: string;
  /** The head the push that fixed it made. */
  fixedAt?: string;
  /** Code that belongs upstream (a review's placement finding): it is filed as a follow-up, never fixed by a bare fix-up. */
  placement?: Placement;
  /** The follow-up issue filed for it, and its repo when that is not the item's. */
  filedAs?: number;
  /**
   * Planned only because the full review of an item approved for merge recommended fixing it (it does not block): a fix of it
   * that will not be tried again at the head lists it again, as a follow-up, and the merge goes on.
   */
  recommended?: true;
  filedIn?: string;
};

// ---- waits (5.1) ----------------------------------------------------------------------------------------------------------

export const WAIT_KINDS = ["ci", "runner", "pod", "github", "author", "item", "access", "paused", "backoff", "infra"] as const;
export type WaitKind = (typeof WAIT_KINDS)[number];

/**
 * A wait's `ref` names the thing waited on; with the kind it is the re-check key (index item_state_wait): an event that
 * carries the same key re-runs exactly the items waiting on it. Build refs with `refs`. A limit AutoCraft sets for itself
 * is `paused` `limit:<action>` (with `until`); `github` `budget:<action>` is only a limit GitHub imposes.
 */
export type WaitRefs = {
  ci: `head:${string}` | `batch:${number}` | `queue:${string}` | `main:${string}`;
  runner: `login:${string}` | `repo:${string}`;
  pod: `workspace:${string}` | `build:${string}`;
  github: `item:${ItemId}` | "rate-limit" | `budget:${string}`;
  author: `login:${string}`;
  item: ItemId | `batch:${number}`;
  access: `login:${string}`;
  paused: `switch:${string}` | `breaker:${string}` | "surge" | `limit:${string}`;
  backoff: `task:${number}` | `item:${ItemId}`;
  infra: HealthLayer;
};
/** The re-check key of one wait kind: emitters and waiters share this one checked form. */
export type RecheckKey = { [K in WaitKind]: { kind: K; ref: WaitRefs[K] } }[WaitKind];

/** The ref forms of WaitRefs, built in one place. */
export const refs = {
  head: (sha: string) => `head:${sha}` as const,
  batch: (id: number) => `batch:${id}` as const,
  queue: (repo: string) => `queue:${repo}` as const,
  /** `main:<repo>`: the repo's default branch, whose `main-ci` event re-checks it. */
  main: (repo: string) => `main:${repo}` as const,
  login: (login: string) => `login:${login}` as const,
  repo: (repo: string) => `repo:${repo}` as const,
  pool: (pool: "workspace" | "build", repo: string): WaitRefs["pod"] => `${pool}:${repo}`,
  item: (k: ItemKey) => `item:${itemId(k)}` as const,
  budget: (action: string) => `budget:${action}` as const,
  /** `switch:<repo>`; `switch("*")` is the global pipeline switch. */
  switch: (repo: string) => `switch:${repo}` as const,
  breaker: (step: string, repo?: string) => (repo ? `breaker:${step}:${repo}` : `breaker:${step}`) as `breaker:${string}`,
  limit: (action: string) => `limit:${action}` as const,
  task: (id: number) => `task:${id}` as const,
};

type WaitBase<K extends WaitKind, D> = { kind: K; ref: WaitRefs[K]; since: string; detail: D };
/**
 * `reportBy`: while no check has reported at the head, when its report bound ends (`ciReportBoundMs`); the CI report timer
 * (waitsDue) re-plans the item then. `restart`: the head's workflow runs were cancelled and rerun once because none reported.
 * `build`: the repo has no CI, and the check is AutoCraft's build and test of the head (design Q5). `main` (ref `main:<repo>`): the
 * head's failing `checks` are the default branch's, red at `sha` (CiFacts.onDefault); a `main-ci` event re-checks it. `redMainPr`:
 * the repo's red-main PR is open or opening. `refused` (ref `main:<repo>`): the merge step's own CI read refused the merge at the
 * head (MergeRefused `main`); the PR's next checks or the default branch's `main-ci` event re-checks it. `required`: with `refused`,
 * the checks GitHub's branch protection requires that fail only where the default branch fails.
 */
export type CiWait = WaitBase<"ci", { head: string; running: number; total: number; batch?: number; reruns?: number; reportBy?: string; restart?: true; build?: true; main?: { sha: string; checks: string[]; redMainPr?: true }; refused?: string; required?: string[] }>;
/** Why a runner wait waits: busy means every slot of a ready runner is in use. */
/** `no-model`: the runner offers no accepted model of a tier the task needs. */
export type RunnerWhy = "offline" | "busy" | "quota-held" | "login-refresh" | "not-ready" | "no-model" | "not-opted-in" | "manual-only";
export type RunnerWait = WaitBase<"runner", { task: TaskKind; taskId?: number; login?: string; offlineSince?: string; why?: RunnerWhy }>;
export type PodWait = WaitBase<"pod", { pool: "workspace" | "build"; workspaceId?: string; unhealthy?: string }>;
/**
 * `subject`: which call GitHub refused, for `what: "refused"`. `what: "upstream"`: an autorepin's upstream pull request that only
 * GitHub can answer for (merged, and its commit must reach `branch`; or the mirror does not have it), with `item` the upstream
 * and `reason` the last reading; the registered poll re-reads it. `what: "deps"`: the head's dependency manifests (src/deps)
 * are not read yet; the same poll reads them.
 */
export type GithubWait = WaitBase<"github", { what: "mergeable" | "refused" | "rate-limit" | "budget" | "log" | "changes-requested" | "mirror" | "upstream" | "deps"; subject?: "merge" | "fork-runs" | "close"; reason?: string; reviewer?: string; item?: ItemKey; branch?: string; head?: string }>;
export type AuthorWait = WaitBase<"author", { what: "push" | "reply" | "ready"; asked?: string; askedBy?: string }>;
/** `hidden`: the item is in a repo the waiting item's viewers may not see; it is shown without its name. */
export type ItemWait = WaitBase<"item", { item?: ItemKey; batch?: number; why: "implementation-pr" | "car-ahead" | "blocker" | "upstream-pr" | "update-line"; hidden?: true }>;
export type AccessWait = WaitBase<"access", { login: string; write: "merge" | "close" | "comment" }>;
/** `until` only for a limit, and always there (design I7): a switch, breaker or surge pause carries no time. */
export type PausedWait =
  | (WaitBase<"paused", { by: "limit"; step?: string }> & { ref: `limit:${string}`; until: string })
  | (WaitBase<"paused", { by: "switch" | "breaker" | "surge"; step?: string }> & { ref: Exclude<WaitRefs["paused"], `limit:${string}`>; until?: never });
/** A task's infra backoff (`task:<id>`), or a merge tried again at a time after a refusal that clears by itself (`item:<id>`, MergeRefused `retryAt`). */
export type BackoffWait =
  | (WaitBase<"backoff", { taskId: number; infraFailures: number; layer?: InfraLayer }> & { ref: `task:${number}`; until: string })
  | (WaitBase<"backoff", { merge: string }> & { ref: `item:${ItemId}`; until: string });
export type InfraWait = WaitBase<"infra", { layer: HealthLayer; taskId?: number; error?: string }>;
export type Wait = CiWait | RunnerWait | PodWait | GithubWait | AuthorWait | ItemWait | AccessWait | PausedWait | BackoffWait | InfraWait;

/**
 * A wait kind's bound before the row reads Delayed (design 2.6 overdue). A number is milliseconds; `ci-median-x2` is twice the
 * repo's median CI time; `follows-item` takes the other item's; `until` is the wait's own time; `null` is no bound.
 */
export type WaitBound = number | "ci-median-x2" | "follows-item" | "until" | null;

/**
 * The design's table of wait kinds: what each waits for, what ends it and what re-checks it. English; the view translates.
 * `delayedAfter` is the kind's bound; `delayedAfter(wait)` below gives the bound of one wait, by its detail.
 */
export const WAIT_TABLE: Record<WaitKind, { waitsFor: string; endsOn: string; recheck: string; delayedAfter: WaitBound }> = {
  ci: { waitsFor: "Checks at the head, a batch's CI, or the default branch's CI that fails the head's checks", endsOn: "Check results settle; the head changes; the default branch's head settles", recheck: "Checks webhook; mirror poll; the default branch's CI event", delayedAfter: "ci-median-x2" },
  runner: { waitsFor: "A Task Runner that may take the task", endsOn: "A runner claims it", recheck: "Runner heartbeat, a runner's status going stale, settings or opt-in change", delayedAfter: 30 * 60_000 },
  pod: { waitsFor: "A workspace or build pod", endsOn: "The pod is ready", recheck: "Pod events; capacity freed", delayedAfter: 30 * 60_000 },
  github: { waitsFor: "Data or permission GitHub has not given", endsOn: "The data arrives; the rule clears", recheck: "Any mirror event on the item; the registered poll", delayedAfter: 30 * 60_000 },
  author: { waitsFor: "The author's push, reply or ready-for-review", endsOn: "Their push or comment", recheck: "Mirror event on the item", delayedAfter: null },
  item: { waitsFor: "Another item or batch", endsOn: "That item merges, closes or moves", recheck: "That item's state change", delayedAfter: "follows-item" },
  access: { waitsFor: "A person's sign-in, so a write runs as them", endsOn: "They sign in", recheck: "Sign-in event", delayedAfter: 24 * 60 * 60_000 },
  paused: { waitsFor: "A switch, breaker or limit that covers this work", endsOn: "Resume; a raised limit; the limit's time", recheck: "Switch, breaker or limit change; the time coming due", delayedAfter: "until" },
  backoff: { waitsFor: "A failure backoff", endsOn: "The time", recheck: "The time coming due", delayedAfter: "until" },
  infra: { waitsFor: "A layer of AutoCraft that is unhealthy or misconfigured", endsOn: "Its health check passes", recheck: "Health change; every 60 minutes", delayedAfter: 0 },
};

/**
 * One wait's bound before the row reads Delayed: the kind's, except where design 5.1 sets none by detail: a reviewer's
 * requested changes (github) and a switch or breaker (paused; only a limit's `until` bounds it). An autorepin's upstream
 * (github) has none either: another repository's merges and branches set its pace, and the task itself ends it after 7 days.
 * Nor has a wait for the default branch (ci `main`) while the repo's red-main PR is open or opening: that PR and its health
 * check carry the delay. Without one (the repo has no Fix red main approval) nothing of AutoCraft's ends the wait, so it keeps
 * the kind's bound.
 */
export function delayedAfter(wait: Wait): WaitBound {
  if (wait.kind === "ci" && wait.detail.main?.redMainPr) return null;
  if (wait.kind === "github" && (wait.detail.what === "changes-requested" || wait.detail.what === "upstream")) return null;
  if (wait.kind === "paused" && wait.detail.by !== "limit") return null;
  return WAIT_TABLE[wait.kind].delayedAfter;
}

/** The least time CI at a head may take to report a first check before AutoCraft restarts its runs (design 5.1). */
export const CI_REPORT_MIN_MS = 30 * 60_000;

/** The report bound of CI at a head: twice the repo's median CI time (src/data/item/ci-duration.ts), at least CI_REPORT_MIN_MS. */
export function ciReportBoundMs(medianMs: number | null | undefined): number {
  return Math.max(CI_REPORT_MIN_MS, 2 * (medianMs ?? 0));
}

/** Losses of AutoCraft's build and test at one head before the item waits `infra` on the pod layer, re-tried hourly. */
export const BUILD_CHECK_LOSSES = 3;

/** The check name AutoCraft's build and test reads as in a repo with no CI. */
export const BUILD_CHECK_NAME = "AutoCraft build and test";

/** The one recheck interval of an infra wait (design 3.5). */
export const INFRA_RECHECK_MS = 60 * 60_000;
/** How long an event a write transaction stored is left to that commit before the item step applies it (src/item/events.ts). */
export const INBOX_LEASE_MS = 5 * 60_000;

/** The poll of a `github` wait on an autorepin's upstream (`what: "upstream"`): first at the next item step, then each period. */
export const UPSTREAM_POLL_MS = 5 * 60_000;

// ---- questions (6) --------------------------------------------------------------------------------------------------------

export const QUESTION_KINDS = ["recommendation", "decision", "author-work", "failed-twice", "cannot"] as const;
export type QuestionKind = (typeof QUESTION_KINDS)[number];

/**
 * What a `cannot` question says only a person can do (design 5.2). `protected-file` and `too-large` (a diff too large to
 * review automatically, so a person reviews it) come from a task's end (`FailedEnd.cannot`, src/task/contract.ts); the other
 * three from the merge facts.
 */
/**
 * `cannot-push`: GitHub refuses AutoCraft's push to the PR's branch for good (an author's fork without maintainer edits, a protected
 * branch, the app's missing workflows permission). `fork-workflows`: the push changes CI workflow files on the author's fork, which
 * GitHub lets no app push, whatever its permissions.
 */
/** `ci-silent`: no check reported at the head after the one restart of its workflow runs, or with no run to restart (design 5.1). */
export type CannotRule = "human-review" | "protected-file" | "too-large" | "approver-access" | "base-not-default" | "cannot-push" | "fork-workflows" | "ci-silent";

/**
 * A decision about the PR's dependency links (design 5.2). `upstream-closed`: a PR it waits on (LinkFacts.waitsOn) was closed
 * without a merge; `detail` names it. `dependency-cycle`: it and the PRs it waits on wait on each other (LinkFacts.cycle);
 * `detail` names the chain.
 */
export type LinkRule = "upstream-closed" | "dependency-cycle";

/** What asked, re-checked by `causeHolds` (src/item/next.ts); `head` is the item head it was asked at. */
export type Cause =
  /**
   * `taskId` null: carried over at the cut-over, `pr` names the closed implementation PR (2.8 check 6), or `neededBy` names the
   * items with goal merge that wait on this PR, which nobody started (2.7 check 6).
   */
  | { kind: "recommendation"; head: string | null; taskId: number | null; pr?: number; neededBy?: string[] }
  /**
   * `taskId` null: carried over at the cut-over, a later head of a rule-approved PR has sensitive content (2.7), or `rule`
   * names a decision about the PR's dependency links.
   */
  | { kind: "decision"; head: string | null; taskId: number | null; rule?: LinkRule; detail?: string }
  | { kind: "author-work"; head: string; from: string; taskId: number }
  | { kind: "failed-twice"; head: string | null; task: TaskKind; taskId: number; trigger?: string }
  /** `taskId`: the task whose end found it (`FailedEnd.cannot`); absent for a rule the merge facts found. */
  | { kind: "cannot"; head: string | null; rule: CannotRule; detail?: string; taskId?: number };

export type QuestionOption = { label: string; commands: Command[] };
export type QuestionState = "open" | "answered" | "withdrawn";

export type Question = {
  id: number;
  item: ItemKey;
  kind: QuestionKind;
  text: string;
  /** What a yes runs. */
  recommendation: Command[];
  options: QuestionOption[];
  cause: Cause;
  taskId: number | null;
  askedAt: string;
  /** The logins whose inbox shows it: starter, approver, the item's chat participants (owner, 11-28). */
  inbox: string[];
  state: QuestionState;
  answer?: { by: By; text: string; commands: Command[] };
  withdrawn?: { at: string; why: string };
};

/**
 * What `next()` asks for; `ask()` (src/item/questions.ts) stores it. `inbox`: people beside the item's own starter, approver
 * and conversation whose inbox shows it (a needed-by question: the dependants' starters and approvers).
 */
export type Ask = { kind: QuestionKind; text: string; recommendation: Command[]; options?: QuestionOption[]; cause: Cause; inbox?: string[] };

// ---- the item row (2.1, 8.1) ----------------------------------------------------------------------------------------------

/** A failing test or failure location, the key red-main comparisons use (design 4.3): never a check name. */
export type FailingTest = { id: string; location?: string; check?: string };

/** A review's recommendation (`TaskResult.recommendation`): what a yes runs, and its words. */
export type Recommendation = { text: string; commands: Command[] };

/** A pending `ask author` (design 7.1): posted to the author; it holds wait `author` until their push or comment after `at`. */
export type AuthorAsk = { by: By; at: string; text?: string };

/**
 * A person's `ignore <pull request>`: the PR goes on without its link to `item`, the text link for good and a pin while the
 * head the pin was read at is `head` (the PR's head when the person said it).
 */
export type Ignored = { item: ItemKey; head: string | null };

/** The item is in its repo's merge queue: next() last returned `merge` at `head` (design 4.2). */
export type MergeQueued = { head: string; mode: "direct" | "batch"; at: string };

/**
 * A merge call the mechanics reported started (MergeEvent `merge-started`) and that has no result yet. `call` is what the
 * merge mechanics can check is still live (`mergeCallLive`, src/merge/adapter.ts): the row alone never proves it.
 */
export type MergeStarted = { head: string; at: string; call: MergeCall };

/**
 * The last merge call the mechanics refused (MergeEvent `refused`), as next() reads it (design 3.6). `retryAt`: the merge is tried
 * again then, whatever else happens (a refusal from GitHub or the network, or one that says nothing yet); `stale`: the PR is behind
 * a default branch that requires up-to-date branches, or its CI ran on an older default branch, so it goes to the next batch.
 */
/**
 * `main`: a refusal for the PR's CI, judged against the default branch as src/merge/ci-state.ts mainMark read it then. `required`: the
 * checks GitHub requires that failed only where the default branch fails, so GitHub blocked the merge. `conflict`: a batch found
 * the PR's conflict resolution `commit` (`Landing.resolution`; null for a head that merged cleanly then) no longer merging with the
 * default branch at `main`.
 */
export type MergeRefused = { head: string; at: string; reason: string; canClear: boolean; missingToken: boolean; retryAt?: string; stale?: boolean; main?: string; required?: string[]; conflict?: ResolutionConflict };
/** A conflict resolution a batch judged: its commit (null: the head as it was) and the default branch head it no longer merges with. */
export type ResolutionConflict = { main: string; commit: string | null };

export type ItemRow = {
  item: ItemKey;
  kind: ItemKind;
  state: State;
  goal: Goal | null;
  /** Goal merge: a full review first (`review and merge`). */
  fullReview: boolean;
  started: By | null;
  /** The merge approval. On an issue: `implement and merge`. */
  approved: By | null;
  acceptedHead: string | null;
  /**
   * The head of a person's last command or answer on the item (a start, a yes, a `do`); delta reviews and our own pushes
   * never move it. Check 14 approves fork runs only at this head (design 2.7).
   */
  seenHead: string | null;
  weight: number;
  parts: Part[];
  /** Set by an `ask author`; cleared by the reducer when the author pushes or comments after it. */
  authorAsk: AuthorAsk | null;
  /** A person's pushing tasks waiting behind the live pushing task (I10), oldest first; next() check 5 starts the first. */
  requests: TaskSpec[];
  /** Set exactly while next() returns `merge`: the merge queue is these rows (`queueOf`, src/merge/adapter.ts). */
  mergeQueued: MergeQueued | null;
  /** From MergeEvent `merge-started` until its result, a head move, or the facts finding the call lost (I2). */
  mergeStarted: MergeStarted | null;
  /** From MergeEvent `refused` until the head moves, a later merge starts, or a mirror event that can clear it (design 6.2). */
  mergeRefused: MergeRefused | null;
  /** The retry counts' reset point (design 3.5): a head move, an answer or a person's command. Null: count every task at the head. */
  triesSince: string | null;
  /** Set exactly in state waiting (I3). */
  wait: Wait | null;
  /** Set exactly in state parked (I5). */
  parked: Parked | null;
  /** An issue's implementation PR. */
  prNumber: number | null;
  /** A red-main PR's targets, set by the reducer from `PrFacts.redMain`; null for any other item. `queueOf` reads it. */
  redMain: FailingTest[] | null;
  /** A person's `ignore`s (design 7.1): the links to these items that the PR goes on without. */
  ignored: Ignored[];
  version: number;
  updatedAt: string;
};

// ---- facts (2.7, 2.8) -----------------------------------------------------------------------------------------------------

/** A task that is live on the item (queued or running). A queued task's wait is `queuedHold()` (src/item/next.ts), from these facts. */
export type LiveTask = {
  task: Task;
  /** A run is claimed and running. */
  claimed: boolean;
};

/** The item's live tasks: at most one pushing task (I10), and the read-only ones. */
export type LiveTasks = { pushing: LiveTask | null; readOnly: LiveTask[] };

/**
 * The retry counts of one task kind at one head since `ItemRow.triesSince` (design 3.5); a `do` task counts on its own
 * (`triesKey`). `lastTaskId`: the newest counted task of the key. `own`: how many of the `work` tries failed for AutoCraft's own
 * fault (`FailedEnd.own`) under the code running now; such tries from before the last release by new code are not in `work`.
 * `lastLayer`: the layer of the newest run's infra end; `lastFault`: the newest run ended on AutoCraft's own fault (FaultEnd).
 */
export type Tries = {
  head: string | null; since: string | null; work: number; infra: number; own?: number; lastLayer?: InfraLayer; lastFault?: true; lastEndedAt?: string; nothingToDo?: boolean;
  lastTaskId?: number;
};
/** The key of `FactsBase.tries`: the kind, or `do:<taskId>` for a do task. */
export type TriesKey = Exclude<TaskKind, "do"> | `do:${number}`;
/** The tries key of a task; null for a do spec not yet inserted (it has no tries). */
export function triesKey(task: { kind: TaskKind; id?: number; taskId?: number }): TriesKey | null {
  if (task.kind !== "do") return task.kind;
  const id = task.id ?? task.taskId;
  return id === undefined ? null : `do:${id}`;
}

/** Where a model task would run first, for the runner wait it reads until a runner claims it. */
/**
 * Whether a model can read and answer what one person writes on an item now (src/runner/core-route.ts talkOf): `own` their own
 * Task Runner, `opted-in` another user's Interactive slots, `busy` those all in use (`ahead`: interactive calls queued before it),
 * `none` nothing. `changes`: their own Task Runner can take a change, which runs nowhere else.
 */
export type Talk = { state: "own" | "opted-in" | "busy" | "none"; ahead?: number; changes: boolean };

export type RunnerFacts = {
  /** The login whose runner is tried first (approver or starter), or null when only opted-in runners may take it. */
  first: string | null;
  /** A runner that may take a model task of this item is ready now. */
  ready: boolean;
  offlineSince?: string;
  why?: RunnerWhy;
};

/**
 * Whether a pod of each pool can start now (`podsOf`, src/item/facts.ts); a pod wait until one can. `misconfigured`: why no
 * workspace can start whatever the capacity (not exactly one session environment), an infra wait on layer workspace.
 */
export type PodFacts = {
  workspace: boolean; build: boolean; misconfigured?: string; unhealthy?: string;
  /** Whether a read-only task (a review, a reply) may take a workspace: only while one slot stays free for pushing tasks. Absent: as `workspace`. */
  readOnly?: boolean;
  /** When a workspace of the item's repo last got ready (while it still is): it ends an infra wait on the workspace or pod layer. */
  readyAt?: string;
};

/** A switch, breaker or limit that covers a step of this item, as the paused wait it gives; `until` only for a limit (I7). */
export type Pause =
  | { ref: `limit:${string}`; by: "limit"; step?: string; until: string }
  | { ref: Exclude<WaitRefs["paused"], `limit:${string}`>; by: "switch" | "breaker" | "surge"; step?: string; until?: never };

export type CiState = "pending" | "unreported" | "green" | "red";
export type CiFacts = {
  head: string;
  state: CiState;
  total: number;
  running: number;
  /**
   * The mirror names failing checks only, so facts fill `{ id: "check:<name>", check: <name> }`; tests and locations come
   * from a log read (`noNewFailures`, src/mainci/no-new.ts, reads the head's logs for these entries).
   */
  failing: FailingTest[];
  failingChecks: string[];
  /** The failed workflow runs at the head (ids from the checks' links), what a `rerun-failed` effect reruns (check 17). */
  failingRunIds: string[];
  /**
   * Every failure is a time-out, a cancel or a lost runner, or its log shows a network or runner error and no error in the code
   * (design 2.7 check 17).
   */
  transient: boolean;
  /**
   * The failed tests, when the failure is tests only and nothing in the log ties them to the PR's changed files (no build or lint
   * error, no failed test in a changed module, no panic or backtrace location in a changed file): a flaky test, rerun once before a
   * CI fix (src/task/ci-triage.ts). Absent or empty otherwise.
   */
  flakyTests?: string[];
  rerunsAtHead: number;
  /** Every failing test also fails on the default branch at the CI's base or its current head (4.3); unknown while a log is unread. */
  noNewFailures: boolean | "unknown";
  /**
   * The failures came in with the default branch (design 4.3): none is in the default branch's set at its current head, which is
   * green, and every one is in the set of an earlier red default-branch head, this sha (a check whose log names no test or location
   * failed there by its name). The branch took in a red default branch
   * (or its CI tested one), so merging the current default branch clears them. Absent otherwise.
   */
  fromDefault?: string;
  /**
   * The failures are the default branch's, which is still red (design 4.3): its red head `sha` fails every one, a check whose log
   * names no test or location by its name. `checks` are the PR's failing checks. The item waits for the default branch (next.ts
   * mainWait) instead of a CI fix; once it is green, `fromDefault` takes over. `redMainPr`: the repo's red-main PR is open or
   * opening (src/item/red-main.ts redMainState), which carries the default branch's delay. Absent otherwise.
   */
  onDefault?: { sha: string; checks: string[]; redMainPr?: true };
  /** Fresh by src/merge/fresh.ts; `unknown` while it cannot be read. */
  fresh: boolean | "unknown";
  /** Fork runs wait for approval at this head. */
  forkRunsAwaiting: boolean;
  /** The approve-runs effect at this head failed for good (GitHub refused it): check 14 waits `github` instead of approving again. */
  forkApprovalRefused: { at: string; reason: string } | null;
  /** Commits after the head a person saw touch `.github/` (fork runs are then never approved). */
  touchesWorkflows: boolean;
  /** When the head was first seen; the report bound of a head with no check counts from it. Absent: no bound applies. */
  seenAt?: string;
  /** The repo's median CI time (src/data/item/ci-duration.ts); null without history. */
  medianMs?: number | null;
  /**
   * The `restart-ci` effects sent at this head (design 5.1): how many (the next one's key), and the newest one the outbox did
   * not skip (an item asking or parked skips it): pending, done with the runs it found and those it reran, or failed for good.
   * `at`: when it settled, or was added while pending. Null for none.
   */
  restart?: { sent: number; last: { state: "pending" | "done" | "failed"; at: string; runs: number | null; rerun: number | null; error: string | null } | null } | null;
  /**
   * A repo with no CI, an item with goal merge, and no GitHub check at the head (design Q5): AutoCraft's build and test of the
   * head, which `state` and the failing check read in place of GitHub's checks. Absent otherwise.
   */
  build?: BuildCheck;
};

/**
 * AutoCraft's build and test of a head. `none`: nothing runs or ran at the head (next() requests one). `running`: requested,
 * queued or running. `passed`/`failed`: the build task's end (`taskId`), or the gate's build and test of the push that made the
 * head. `tries`: the requests at the head (the next request's key); `lost`: those whose task ended without running its steps,
 * the last at `lostAt` with `error`.
 */
export type BuildCheck = {
  /** `unread`: whether the head has the build AutoCraft runs is not read yet. */
  state: "unread" | "none" | "running" | "passed" | "failed";
  taskId: number | null;
  tries: number;
  lost: number;
  lostAt: string | null;
  error: string | null;
  /** The plan step that failed (`failed`). */
  step?: string;
};

/** The reviews that cover the item's code (checks 8–11). */
export type ReviewFacts = {
  /** The head is the accepted head or reached from it by AutoCraft's own pushes (I8). */
  headAccepted: boolean;
  /** A full review covers an accepted head. */
  fullCovered: boolean;
  /** A final check (or the full review) covers the head's code. */
  finalCovered: boolean;
  /** Goal review: the review is done and its recommendation is ready to ask. */
  reviewDone: boolean;
  /** The newest review task's result, for the recommendation. */
  lastReviewTaskId: number | null;
  /** That review's recommendation; null while none is ready. */
  recommendation: Recommendation | null;
  /** The accepted head is our push the mirror has not seen yet: reached from the mirror's head by our own pushes alone (next() waits github "mirror"). */
  aheadOfMirror?: boolean;
  /** Our push someone removed: the mirror read the PR after our push of the accepted head was done and its head is still under it (an author force-pushing an older branch). That push; next() check 8 reviews the head as the author's move. */
  ownPushUndone?: string | null;
};

/**
 * Merge facts, by source. The merge runs as `runsAs(row)`: the approver, or the app (null) for the automatic merge rule.
 */
export type MergeFacts = {
  /**
   * From the kept merge mechanics' batch tables: the batch the item is in; null when it is in none. `rerun`: the batch's CI failed and
   * its one rerun of the failed runs was made; the batch waits for that rerun's result. `ci`: from the batch PR's stored checks at
   * the batch commit, with the repo's optional checks left out, how many still run of how many; absent while none are stored there.
   */
  batch: { id: number; ref: string; rerun?: boolean; ci?: { running: number; total: number } } | null;
  /** From the same tables: the item ahead whose car this one waits behind. */
  behind: ItemKey | null;
  /** From the mirror: GitHub says it can be merged now. */
  mergeable: "mergeable" | "conflicting" | "unknown";
  /**
   * `ItemRow.mergeStarted` at the current head whose call `mergeCallLive` (src/merge/adapter.ts) finds live: the merge call
   * is in flight, so the item is working (I2). Null when the row has none, or its call is lost.
   */
  inFlight: { head: string; since: string } | null;
  /** `ItemRow.mergeRefused` at the current head. A missing-token refusal counts only while the approver has not signed in since. */
  /**
   * A CI refusal (`main`) counts only while the default branch reads as it did then: the PR's checks changing clears it (reduce.ts),
   * and so does the branch's next head or state, which its `main-ci` event re-checks.
   */
  refused: { reason: string; canClear: boolean; at: string; missingToken: boolean; retryAt?: string; stale?: boolean; main?: string; required?: string[]; conflict?: ResolutionConflict } | null;
  /**
   * GitHub kept reporting the mergeable state as unknown at this head, and the REST read that asks it to compute the state
   * answered nothing either (src/item/ci-poll.ts): the branch is updated once, then the PR waits `github` for the state. Absent: false.
   */
  mergeableStuck?: boolean;
  /** From the access tables: the person the merge runs as still has write access; true when it runs as the app. */
  approverCanWrite: boolean;
  /** From the token store: a token for the person the merge runs as; true when it runs as the app. */
  approverToken: boolean;
  /** A rule only a person can satisfy refuses the merge (human-review, base-not-default), from the mirror's rules or `refused`. */
  humanRule: CannotRule | null;
  /**
   * The newest batch the PR failed alone in at its current head: the batch commit whose CI failed, and the tests that failed
   * there (from its failed-alone event), and the batch's summary (the failure's tail when it failed before CI, at the combined
   * tree's build). Null once the default branch moved past the batch's base: the PR is batched again on the new one.
   */
  failedAlone: { batch: number; commit: string | null; summary: string | null; failing: FailingTest[] } | null;
};

/**
 * The login a merge, and the other writes made as the approver, run as: null (the app identity) when the automatic merge
 * rule approved the item, or when nobody did.
 */
export function runsAs(row: Pick<ItemRow, "approved">): string | null {
  const login = row.approved?.login ?? null;
  return login === AUTO_RULE ? null : login;
}

/** The person who approved the item, else the person who started it; null when only the automatic merge rule did, or nobody. */
export function personOf(row: Pick<ItemRow, "approved" | "started">): string | null {
  return [row.approved?.login, row.started?.login].find((l): l is string => !!l && l !== AUTO_RULE) ?? null;
}

/** Whether a person (not the automatic merge rule) started or approved the item. */
export const startedByPerson = (row: Pick<ItemRow, "approved" | "started">): boolean => personOf(row) !== null;

/** A pending effect GitHub's limit held back (src/effects/outbox.ts): its key, the limit's wait ref, and when it is sent again. */
export type PacedEffect = { key: string; ref: "rate-limit" | `budget:${string}`; until: string };

type FactsBase = {
  item: ItemKey;
  row: ItemRow;
  now: string;
  /** The item's pending effects held back by GitHub's write budget or rate limit; absent or empty: none. */
  paced?: PacedEffect[];
  question: Question | null;
  live: LiveTasks;
  /** Retry counts at the current head since `row.triesSince`, by `triesKey`. */
  tries: Partial<Record<TriesKey, Tries>>;
  /**
   * The item's runner route by task kind: the approver's or starter's runner first, then runners opted in for the repo and
   * that kind (a red-main PR's ci-fix: the Fix red main opt-in). Absent for a harness kind (HARNESS_KINDS).
   */
  runner: Partial<Record<TaskKind, RunnerFacts>>;
  /** Each person whose own task is live or requested on the item: their runner (their `do` and `ask` run there, design 7.2). */
  ownRunners: Record<string, RunnerFacts>;
  pods: PodFacts;
  /** Pauses that cover this item's steps, by task kind and `merge`. */
  paused: Partial<Record<TaskKind | "merge", Pause>>;
  /** Unhealthy layers, with when they went unhealthy. */
  infra: Partial<Record<HealthLayer, string>>;
  /** When newly deployed code last released AutoCraft's own faults (src/runner/core-health.ts releaseFaults): it ends infra waits from before it. */
  released?: string;
  /**
   * The upstream pull requests of the item's live and requested autorepins, keyed by the upstream's id (`TaskTrigger.upstream`);
   * none for an autorepin whose target names no tracked repository.
   */
  repins: Record<string, RepinFacts>;
  /** The item's relations to other items (src/deps/links.ts); absent reads as none. */
  links?: LinkFacts;
};

/**
 * What an item waits on and what waits on it. `waitsOn`: the relations the mirror found (a PR head that pins a commit or branch
 * of another tracked repo's PR, or a text that says it depends on one), without those a person ignored, each with the other
 * item's state as the mirror has it (`unknown`: the mirror does not have it). A person's autorepin is held by its own task
 * (`repins`). `atHead`: a manifest link was read at the item's current head (a text link always is). `repinRan`: an automatic
 * autorepin of that PR ended on this item. `neededBy`: the open items with goal merge, not parked, that have a link to this
 * item they did not ignore; `neededByPeople`: their starters and approvers. `depsUnread`: the PR head's manifests are not read
 * yet (src/deps/policy.ts readsDeps), so a pin on an open PR may still be unknown; `depsGaveUp`: their reads failed through
 * the infra retry series (depsReadState), and the PR goes on without them. `cycle`: a chain of PRs with goal merge that wait
 * on each other through this one (the chain from this item to the one that waits on it); `asks`: this item is the one the
 * cycle asks on (the first of the chain by repo and number). `hidden`: the other repos named here whose items this item's
 * viewers may not see (not public, and not its own repo).
 */
export type LinkFacts = {
  waitsOn: WaitLink[]; neededBy: ItemKey[]; neededByPeople: string[]; depsUnread: boolean; depsGaveUp?: { head: string; fails: number };
  cycle?: { chain: ItemKey[]; asks: boolean }; hidden?: string[];
};
/** `head`: the PR head a manifest link was read at (null for a text link); a person's `ignore` of the link names it. */
export type WaitLink = { item: ItemKey; source: "manifest" | "body"; state: "open" | "merged" | "closed" | "unknown"; pin: string | null; head: string | null; atHead: boolean; repinRan: boolean };

/**
 * The upstream pull request an autorepin follows, and why the autorepin still waits on it (null: it can run). `on: "github"`:
 * only GitHub can say when it ends (merged, and `via` must hold its commit; or the mirror does not have it), so it waits
 * `github` with the registered poll; otherwise it waits `item` on the upstream while the mirror has it open.
 */
export type RepinFacts = { item: ItemKey; waits: string | null; on?: "github"; via?: string };

export type PrFacts = FactsBase & {
  kind: "pr";
  /** `authorActiveAt`: the author's last push or comment on the item (check 6a). */
  github: { state: "open" | "merged" | "closed"; draft: boolean; head: string; base: string; defaultBranch: string; author: string; authorActiveAt: string | null; fork: boolean; maintainerCanModify: boolean };
  /**
   * A red-main PR (design 4.4): the default branch's failing tests it exists to fix, derived from its branch (which names the
   * default-branch head it was cut from, src/item/red-main.ts) and the failures stored for that head. Null for any other PR.
   */
  redMain: FailingTest[] | null;
  /**
   * A red-main PR's branch, change and default branch; absent for any other PR (a red-main PR without it reads as `unread`).
   * `change`: whether the head differs from the default branch it merges into (GitHub's changed files, additions and
   * deletions of the head); `unread` while the mirror has none. `main`: the default branch's newest head and whether it counts
   * as red; null with no head stored. A red-main PR with no change merges nothing: it is closed once the default branch is green.
   */
  redMainChange?: { branch: string; change: "none" | "some" | "unread"; main: { sha: string; red: boolean } | null };
  /**
   * The sensitive-content reasons of the current head (src/core/sensitive.ts: README, brand files, CI and build configuration,
   * third-party links), loaded only for a goal-merge PR the automatic rule alone approved: the rule's intake checks the head it
   * takes up, and this checks every later head before the merge. Empty: none. `unread`: GitHub could not be read for this head
   * yet (read outside the reducer's transaction, `prefetchSensitive`). Absent for any other PR.
   */
  sensitive?: string[] | "unread";
  /** Where AutoCraft's merge of the default branch into the PR lands (design 2.7 checks 13 and 19). */
  landing: Landing;
  ci: CiFacts;
  review: ReviewFacts;
  merge: MergeFacts;
};

/**
 * Where AutoCraft's merge of the default branch into a PR lands. `branch`: on the PR's branch, through `update` or `conflict`.
 * `own-side`: the branch cannot take it from AutoCraft, so a merge batch merges the PR's head with the default branch, and a
 * conflict is resolved on AutoCraft's side for that batch. `why`: the merge brings CI workflow changes to a branch on the author's
 * fork, which GitHub lets no app push (`fork-workflows`, while AutoCraft writes as the GitHub App); GitHub refused AutoCraft's push
 * to a fork that allows no edits by maintainers (`edits-off`, until the mirror says it allows them or the tries are reset after the
 * refusal); null when only a resolution keeps it there. Read from the mirror (head repository, maintainer edits), the GitHub
 * identity and the refusal recorded at the head (src/data/landing, why `push-denied` there). `resolution`: the newest conflict
 * resolution made for a batch at the head, kept whatever the tries count since.
 */
export type Landing = {
  to: "branch" | "own-side";
  why: "fork-workflows" | "edits-off" | null;
  resolution: { commit: string | null; base: string; remote?: string; branch?: string; at: string } | null;
};

export type IssueFacts = FactsBase & {
  kind: "issue";
  github: { state: "open" | "closed"; author: string; authorActiveAt: string | null; defaultBranch: string; defaultHead: string | null };
  /** The issue review's result is ready to ask as a recommendation. */
  reviewDone: boolean;
  /** The newest issue review task and its recommendation; null when there is none. */
  review: { taskId: number; recommendation: Recommendation | null } | null;
  implementationPr: { number: number; state: "open" | "merged" | "closed" } | null;
  /** The close effect sent after the implementation PR merged failed past its last retry: next() waits `github` and sends nothing. */
  closeRefused: CloseRefused | null;
};

export type CloseRefused = { at: string; reason: string };

export type Facts = PrFacts | IssueFacts;

// ---- next() (2.7, 2.8) ----------------------------------------------------------------------------------------------------

/**
 * The one decision, five variants (I6). `start-task` `hold` is `queuedHold()` (`"harness"`: a harness kind the reducer claims
 * at once); `merge` `hold` is `mergeHold()` until the adapter reports `merge-started`; `wait` sends `effects` first; `done`
 * names the state the item is in.
 */
export type Next =
  | { type: "start-task"; task: TaskSpec; hold: Wait | "harness"; why: string }
  | { type: "merge"; mode: "direct" | "batch"; head: string; hold: Wait; why: string }
  | { type: "wait"; wait: Wait; effects: Effect[]; why: string }
  | { type: "ask"; ask: Ask; why: string }
  | { type: "done"; state: "idle" | "working" | "asking" | "parked" | "merged" | "closed"; why: string };

// ---- events (2.4, 2.6) ----------------------------------------------------------------------------------------------------

/** What a person sent, as applied: the reader's commands, already authorised (src/commands). `head`: the head the person saw. */
export type CommandEvent = { kind: "command"; by: By; commands: Command[]; text: string; head?: string | null };
export type AnswerEvent = { kind: "answer"; by: By; questionId: number; text: string; commands: Command[] | null; head?: string | null };
/**
 * A message a model reads after the request returned (src/commands/request.ts): its `read` job, keyed by the message's event
 * key, reads it and answers with a `reply`. The first item's event holds what the reading needs: every item the message was
 * sent for (`items`, when more than one), where a surface takes the reply (`replyTo`, and `replyAuthor`, the surface's keyed hash
 * of the sender), the question and the head the sender saw.
 */
export type MessageEvent = { kind: "message"; by: By; text: string; items?: ItemKey[]; replyTo?: string; replyAuthor?: string; questionId?: number; head?: string };
/** One item's line in the reply to a message, and whether the message's commands ran there. */
export type ReplyLine = { item: ItemKey; line: string; ran: boolean };
/** What a surface's follow of the items that ran records (src/discord/threads.ts): the sender, the commands read, the sender's keyed hash there. */
export type ReplyFollow = { login: string; command: string; author?: string };
/**
 * AutoCraft's reply to a `message`: what the reading ran or why nothing ran. `to` is the message's event key. `replyTo`: the
 * surface's reply target (a Discord message), which gets one reply for the whole message: only the first item's reply carries
 * it, with every item's line (`items`) and what a follow of the items that ran records (`follow`).
 */
export type ReplyEvent = { kind: "reply"; to: string; text: string; replyTo?: { via: Via; ref: string; items?: ReplyLine[]; follow?: ReplyFollow } };
/** A message from one person to others (`@login …`): shown and sent to them, never run. */
export type NoteEvent = { kind: "note"; by: By; text: string; to: string[] };

/**
 * Everything that can change an item (closed set). Item events carry the item; resource events carry re-check keys and
 * re-run every item waiting on one of them.
 */
export type ItemEvent = { item: ItemKey; at: string; key?: string } & (
  | { kind: "opened"; itemKind: ItemKind }
  | { kind: "head-moved"; head: string; own: boolean; pusher: string | null }
  | { kind: "checks-changed"; head: string }
  /** The activity read stored the files of the PR's head (src/data/mirror/activity.ts): facts read from them are current. */
  | { kind: "files-read"; head: string }
  | { kind: "draft-changed"; draft: boolean }
  /** The PR's base branch changed on GitHub: next() re-reads the base, so a base question whose cause is gone is withdrawn. */
  | { kind: "base-changed"; base: string }
  | { kind: "mergeable-changed"; mergeable: "mergeable" | "conflicting" | "unknown" }
  | { kind: "comment"; author: string; commentId: string }
  | { kind: "review-submitted"; reviewer: string; state: string }
  | { kind: "merged"; by: string | null; sha: string | null }
  | { kind: "closed"; by: string | null }
  | { kind: "reopened" }
  | CommandEvent
  | AnswerEvent
  | MessageEvent
  | ReplyEvent
  | NoteEvent
  | { kind: "auto-eligible" }
  /**
   * The dependency links of `from` (this item, or one linked to it) changed, or `from` started, stopped or parked work that
   * waits on its links: what the item waits on, what waits on it and a cycle through it are read again.
   */
  | { kind: "links-changed"; from: ItemKey }
  /** The app's permissions on the owner's repositories changed, and the item's failed-twice question came from a push GitHub refused for them: the tries reset. */
  | { kind: "permissions-granted"; owner: string }
  | { kind: "run-claimed"; taskId: number; runId: number; runner: string | null }
  | { kind: "run-ended"; taskId: number; runId: number }
  | { kind: "run-lost"; taskId: number; runId: number; layer: InfraLayer; error: string }
  | { kind: "merge-event"; event: MergeEvent }
  /**
   * An effect failed past its retries: a history line only; it never changes the state (design 3.6). A refused merge and a
   * missing token come as MergeEvents; a refused fork-run approval is read back as `CiFacts.forkApprovalRefused`.
   */
  | { kind: "effect-failed"; effectId: number; effect: Effect["kind"]; error: string }
  | { kind: "sweep" }
  | { kind: "migrated" }
);

/**
 * Resource events. `keys` are the re-check keys the emitter knows are affected:
 * - `item-moved`: `{ kind: "item", ref: "<repo>#<n>" }` of the item that moved (its dependants wait on it).
 * - `batch-changed`: `{ kind: "ci", ref: "batch:<id>" }` and `{ kind: "item", ref: "batch:<id>" }` (members and the cars
 *   behind it), and `{ kind: "ci", ref: "queue:<repo>" }` when a batch forms.
 * - `main-ci`: `{ kind: "ci", ref: "main:<repo>" }`; also opens or closes the repo's red-main PR (src/item/red-main.ts).
 * - `runner-changed`, `opt-in-changed`: `{ kind: "runner", ref: "login:<login>" }`, and `repo:<repo>` for each repo it serves.
 * - `pod-ready`, `capacity-freed`: `{ kind: "pod", ref: "<pool>:<repo>" }`; a ready workspace also `{ kind: "infra", ref: "workspace" }`.
 * - `signed-in`: `{ kind: "access", ref: "login:<login>" }`.
 * - `switch-changed`, `breaker-changed`, `limit-changed`: `{ kind: "paused", ref }` as in the wait ref table; a
 *   `switch-changed` with `repo: null` (the global switch) sends `{ kind: "paused", ref: "switch:*" }`.
 * - `health-changed`: `{ kind: "infra", ref: <layer> }`; new code's release of AutoCraft's own faults (layer `harness`, healthy)
 *   also re-checks every infra wait and the open failed-twice questions.
 * - `permissions-changed`: `{ kind: "github", ref: "item:<repo>#<n>" }` of the owner's items that wait on GitHub.
 * - `github-budget`: `{ kind: "github", ref }` (`rate-limit` or `budget:<action>`), sent by the GitHub write wrapper or the
 *   registered poll when the limit resets.
 * - `time-due`: the items `waitsDue` returns (backoff, paused with a limit, infra every INFRA_RECHECK_MS); no keys.
 */
export type RecheckEvent = { at: string; keys: RecheckKey[] } & (
  | { kind: "item-moved"; other: ItemKey; state: State }
  | { kind: "batch-changed"; repo: string; batch: number; change: BatchChange }
  | { kind: "main-ci"; repo: string; head: string; red: boolean; failing: FailingTest[] }
  | { kind: "runner-changed"; login: string }
  | { kind: "opt-in-changed"; repo: string }
  | { kind: "pod-ready"; repo: string; pool: "workspace" | "build" }
  | { kind: "capacity-freed" }
  | { kind: "signed-in"; login: string }
  | { kind: "switch-changed"; repo: string | null }
  | { kind: "breaker-changed"; ref: `breaker:${string}` }
  | { kind: "limit-changed"; ref: `limit:${string}` }
  | { kind: "health-changed"; layer: HealthLayer; healthy: boolean }
  /** The app's permissions on an owner's repositories changed (an installation webhook): what GitHub refused may pass now. */
  | { kind: "permissions-changed"; owner: string }
  | { kind: "github-budget"; ref: Exclude<WaitRefs["github"], `item:${string}`> }
  | { kind: "time-due" }
);

export type Event = ItemEvent | RecheckEvent;
export type EventKind = Event["kind"];

/** One `item_events` row. */
export type EventLine = { id: number; item: ItemKey; at: string; kind: EventKind; actor: string | null; via: Via | null; data: unknown; before: State | null; after: State; line: string };

/** What the reducer did with one event for one item. */
export type Reduced = { item: ItemKey; before: State | null; after: State; next: Next; changed: boolean; line: string | null };

// ---- view (8.3) -----------------------------------------------------------------------------------------------------------

export type ViewLabel = "Not started" | "Working" | "Waiting for author" | "Waiting" | "Needs answer" | "On hold" | "Backlog" | "Merged" | "Closed";

export type View = {
  item: ItemKey;
  kind: ItemKind;
  state: State;
  label: ViewLabel;
  /** The one state sentence, translated: the task and who runs it, the wait and what ends it, the question's recommendation. */
  line: string;
  /** The state sentence's first clause as a sentence, without the runner, counts in parentheses or what ends the wait (line.ts Said). */
  headline: string;
  /** The wait is past its bound (WAIT_TABLE). */
  delayed: boolean;
  goal: Goal | null;
  fullReview: boolean;
  weight: number;
  people: { startedBy: string | null; approvedBy: string | null; heldBy: string | null; answeredBy: string | null };
  question: { id: number; kind: QuestionKind; text: string; yesRuns: Command[]; yesLine: string; options: QuestionOption[] } | null;
  parts: Part[];
  task: { id: number; kind: TaskKind; scope: ReviewScope | "push" | "read-only" | null; runner: string | null; since: string } | null;
  queue: { place: number; of: number; batch: number | null } | null;
  /** An issue's implementation PR; a PR's issue. */
  link: ItemKey | null;
  history: { at: string; kind: EventKind; actor: string | null; line: string }[];
};

/** The instruction of an autorepin AutoCraft starts for a found link (LinkFacts): the upstream as `name#n`. */
export const autoRepinText = (on: ItemKey): string => `${on.repo}#${on.number}`;
