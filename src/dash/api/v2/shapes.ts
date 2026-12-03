// Response shapes of the dashboard API on the new core (design 8.3). Every state field comes from `view()` (src/item/view.ts), so
// "why isn't this moving" is `line` on every page. Pages that showed jobs, lanes and plans read `tasks` and `task_runs`.
// Types only; the web app (T2.11) reads this file. It imports contract types and nothing from the old core.
import type { Command, RequestResult } from "../../../commands/contract.ts";
import type { EventKind, Goal, ItemKey, ItemKind, Part, QuestionKind, QuestionOption, State, Talk, Via, View, ViewLabel, ViewPlan } from "../../../item/contract.ts";
import type { InfraLayer, Outcome, TaskKind, TaskState } from "../../../task/contract.ts";
import type { Rates } from "../../../../web/src/api/types.ts";
import type { CarFeedEntry, CarWait } from "../../../merge/car-feed.ts";

/** The state fields every surface shows, copied from `View`. */
export type StateFields = Pick<View, "label" | "line" | "delayed" | "state" | "goal" | "fullReview" | "weight" | "people" | "queue" | "task">;

/** A person's question as the pages draw it; `yesLine` is the sentence of what a yes runs. */
export type QuestionShape = { id: number; kind: QuestionKind; text: string; yesRuns: Command[]; yesLine: string; options: QuestionOption[] };

/** The mirror's facts about the item that the core row does not hold. */
export type ItemFacts = { title: string; author: string | null; url: string | null; githubState: string; draft: boolean; createdAt: string | null; updatedAt: string | null };

// ---- Items (list) ----------------------------------------------------------------------------------------------------------------

/** `GET /api/v2/items?label=&repo=&kind=&mine=1&q=&cursor=&limit=` */
export type ItemsQuery = {
  label?: ViewLabel; repo?: string; kind?: ItemKind; /** Items where the caller started, approved or has an open question. */ mine?: boolean;
  /**
   * The search (src/core/item-query.ts): qualifiers such as `is:pr label:bug sort:created` filter and sort, the other words match
   * titles. With item references in it (repo#n, owner/repo#n, GitHub links) the list is those items, its qualifiers still applied.
   */
  q?: string;
  cursor?: string; limit?: number;
};

/** The facts a list row shows beside its title. `team` is true for an author on the repo's team; `asksYou` for an open question in the reader's inbox; `waitsForRunner` when the item's live work waits because no Task Runner can take it. A quiet row's `labels` and `linked` are empty. */
export type RowFacts = {
  priority: string | null; size: string | null; ci: "green" | "red" | "pending" | null; comments: number; reactions: number; discord: number;
  linked: number | null; labels: string[]; team: boolean; asksYou: boolean; waitsForRunner: boolean; duplicate: boolean;
};

/**
 * One row. A quiet pull request is veiled for a reader without internals: only `item`, `kind` and `label` say anything (the
 * line is the label, every other field blank).
 */
export type ItemsRow = ItemFacts & StateFields & RowFacts & {
  item: ItemKey; kind: ItemKind; question: QuestionShape | null; /** The mirror head of a pull request, to send back as `head` of a request; null for an issue. */ head: string | null;
};
export type ItemsResponse = {
  rows: ItemsRow[];
  /** The count of tracked items per label. */
  counts: Record<ViewLabel, number>;
  /** The count of items per quick view and common search, by preset id (QUICK_VIEWS, COMMON_SEARCHES). */
  presets: Record<string, number>;
  /** The terms of `q` that were not applied: unknown qualifiers, and the ones the reader may not use. */
  unknown: string[];
  /** The repos the reader sees, for the Repository filter. */
  repos: string[];
  /** Pass as `cursor` for the next page; null on the last. */
  next: string | null;
};

// ---- Item (one) ------------------------------------------------------------------------------------------------------------------

export type ItemRunShape = {
  id: number; try: number; runner: string | null; claimedAt: string; endedAt: string | null;
  /**
   * "outcome", "infra", "stopped" (the session was stopped at its progress limits), "fault" (AutoCraft's own fault) or "unread"
   * (the PR's diff could not be read) once ended.
   */
  end: "outcome" | "infra" | "stopped" | "fault" | "unread" | null; outcome: Outcome | null; layer: InfraLayer | null;
  /** `cost`: what its turns reported, in USD; `costUnreported`: its turns that reported no cost (absent: none), shown as not reported, never as $0. */
  turns: number; cost: number; costUnreported?: number;
  /** Staff only: the failure reason or infra error text. */
  error: string | null;
};
export type ItemTaskShape = {
  id: number; kind: TaskKind; scope: string | null; pushes: boolean; state: TaskState; outcome: Outcome | null;
  requestedBy: string | null; createdAt: string; endedAt: string | null; tries: number; infraFailures: number; notBefore: string | null;
  /** The task's result summary; staff only. */
  summary: string | null;
  /** Staff only: a person's words for a do task. */
  instruction: string | null;
  /** Staff only: the owner statements a review says the change goes against, each with its reason. */
  conflicts: { statement: string; reason: string }[];
  runs: ItemRunShape[];
};
export type ItemQuestionShape = QuestionShape & { state: "open" | "answered" | "withdrawn"; askedAt: string; answeredBy: string | null; answerText: string | null; withdrawnWhy: string | null };

/**
 * `GET /api/v2/items/:repo/:n`: the item's state, its open question and what the reader may do. Its log (tasks, runs, questions,
 * history) is `GET /api/v2/items/:repo/:n/events`. A quiet pull request is veiled for a reader without internals, as a row is.
 */
export type ItemResponse = ItemFacts & StateFields & {
  item: ItemKey;
  /** A pull request's head now; send it back as `head` with a request so the start accepts the head the page showed. */
  head: string | null;
  kind: ItemKind;
  question: QuestionShape | null;
  parts: Part[];
  link: ItemKey | null;
  /** An issue's newest plan (View.plan); null when it has none or is veiled. */
  plan: ViewPlan | null;
  /** A started issue whose plan waits for implement or for changes to it (View.planned). */
  planned: boolean;
  /** The reader may answer and command in this repo. */
  canAct: boolean;
  /** For a reader who may act: whether a model can read what they write here now (own, opted-in, busy, none), and whether a change can run. */
  talk: Talk | null;
  /** The items the duplicate check found to be duplicates of this one, the one kept as the main item first; empty when veiled. */
  duplicates: ItemDuplicate[];
  /** The outside-author budget holds the item: its author is over the daily limit or it came in during a surge, and no operator released it. */
  heldOutside: boolean;
};

/** A duplicate of an item; `main`: the duplicate check keeps it as the main item of the pair. */
export type ItemDuplicate = { item: ItemKey; kind: ItemKind; title: string; state: "open" | "closed" | "merged"; draft: boolean; main: boolean };

// ---- Item events and chat log -----------------------------------------------------------------------------------------------

/** Who an entry is from, for the Events filter: a person's words, AutoCraft's work and writes, GitHub, or bookkeeping (folded). */
export type EventGroup = "people" | "autocraft" | "github" | "bookkeeping";

/** One try of a task as the Events view unfolds it. */
export type EventRunShape = ItemRunShape & {
  /** The model the run's last call went to; null for a harness run. */
  model: string | null;
  /** From claim to end; null while it runs. */
  durationMs: number | null;
  /** Staff only: the agent run of the try's latest model call, whose transcript (live while it runs) is at `/agents/<id>/transcript`. */
  agentRun: number | null;
  /** Staff only, while the try runs: the Task Runner's latest progress line of that call. */
  progress: string | null;
  /** While the try runs: its workspace is installing the dependencies (`packages`, also beside the model call) or being made or seeded (`workspace`). */
  preparing: "packages" | "workspace" | null;
  /** While the try runs: the tool calls its session has made in the workspace so far; `turns` counts only finished model turns. */
  toolCalls?: number;
};

export type EventTaskShape = {
  id: number; kind: TaskKind; scope: string | null; state: TaskState; outcome: Outcome | null; requestedBy: string | null; requestedVia: Via | null;
  endedAt: string | null;
  /** Staff only: the task's result summary. */
  summary: string | null;
  /** Staff only: AutoCraft's reply, for a task that replied. */
  reply: string | null;
};

/**
 * One entry of an item's log. `line` is the sentence people read (English, as `item_events.line`); `cost` is what the entry's runs
 * reported they spent, null for none; `costUnreported`: the turns of its runs that reported no cost (absent: none). `id` is unique across sources: `e<n>` history line, `t<n>` task, `q<n>` question,
 * `w<n>` GitHub write, `c<id>` GitHub comment or review, `a<id>` GitHub timeline event.
 */
export type ItemEntry = { id: string; at: string; group: EventGroup; actor: string | null; line: string; cost: number | null; costUnreported?: number } & (
  /** A person's command, answer, message or note: their words on the surface they used, and AutoCraft's confirmation line, refusal or reply. */
  | {
    kind: "said"; via: Via | null; text: string; reply: string; /** The question it answered. */ answers: number | null;
    /** The event key, which a request's result names as `said`. */
    key: string | null;
    /** A message a model reads after the request returned, whose reply (then `reply`) has not come yet. */
    waiting: boolean;
    /** A note (`@login …`): the people it names; nothing runs. Null for commands, answers and messages. */
    to: string[] | null;
    /** Work it asked for waits for a Task Runner, and the reader may withdraw it (the sender, or an operator). */
    withdrawable?: true;
    /** Who withdrew it. */
    withdrawnBy?: string;
  }
  /** Any other history line of the core. */
  | { kind: "event"; event: EventKind; via: Via | null }
  | { kind: "task"; task: EventTaskShape; runs: EventRunShape[] }
  /** A question AutoCraft asked; the answer is its own `said` entry. */
  | { kind: "question"; question: ItemQuestionShape }
  /**
   * A write AutoCraft made on GitHub and who it was made as: `person` as the login `as`, `app` as the GitHub App, `box` as the
   * instance's own account. `error`: staff only.
   */
  | { kind: "write"; action: string; identity: "person" | "app" | "box"; as: string | null; state: "started" | "done" | "failed"; url: string | null; error: string | null }
  /** A comment, review, label change or force push on GitHub, from the mirror. `review`: a review's verdict. */
  | { kind: "github"; what: string; review: string | null; url: string | null }
);

/** `GET /api/v2/items/:repo/:n/events?before=&limit=`: the item's log, oldest first. Empty for a reader who may not see the item's text. */
export type ItemEventsResponse = {
  item: ItemKey;
  entries: ItemEntry[];
  /** Pass as `before` to read the entries before these; null when there are none. */
  older: string | null;
  /** What every run of the item reported it cost; `costUnreported`: their turns that reported no cost (absent: none). */
  cost: number;
  costUnreported?: number;
};

// ---- Home --------------------------------------------------------------------------------------------------------------------------

/** `GET /api/v2/home`: what needs the caller, what is stuck, and the work in flight. */
export type HomeResponse = {
  counts: Record<ViewLabel, number>;
  /** Open questions in the caller's inbox, oldest first. */
  inbox: (ItemFacts & StateFields & { item: ItemKey; question: QuestionShape })[];
  /** Notes written to the caller that they have not read (opening the item reads them), oldest first. */
  notes: (ItemFacts & StateFields & { item: ItemKey; note: { from: string; text: string; at: string } })[];
  /** Waiting items past their wait's bound, oldest wait first. */
  delayed: (ItemFacts & StateFields & { item: ItemKey })[];
  /** Per tracked repo: the queue length, what is queued and running. */
  repos: { repo: string; queued: number; working: number; asking: number; waiting: number }[];
  /** Runs now: who runs what. */
  running: { taskId: number; item: ItemKey; kind: TaskKind; runner: string | null; since: string }[];
  /** Logins with runs on their Task Runners now, with the number of runs; read by pages of the release before `runnerCount`, which the next release drops. */
  runners: { login: string; runs: number }[];
  /** The connected Task Runners (live credentials with a fresh status, each of a person's counted) and the runs on Task Runners now; absent from servers of before it. */
  runnerCount?: { connected: number; runs: number };
};

// ---- Queue --------------------------------------------------------------------------------------------------------------------------

export type QueueEntryShape = ItemFacts & {
  item: ItemKey; place: number;
  /** The login the merge runs as; null: the app identity. */
  approver: string | null;
  weight: number; head: string;
  /** The car the entry is in, when it is in one. */
  batch: number | null;
  redMain: boolean;
  line: string; label: ViewLabel; delayed: boolean;
  /** Staff only: why the last merge call was refused. */
  refused: string | null;
};
/**
 * A car of a repo's merge train, bottom first: car `index` of `of`, its integration PR once open, its members in build order, and
 * about how many minutes of CI it has left (rounded up to 5; null before its CI started). `phase`: building, running (CI runs),
 * green (it lands next), failed (`failedJob` failed), culprit (failed, and the train asks which PR caused it). `ciEndsAt`: when its
 * CI is expected to end; null before its CI started.
 */
export type QueueCarShape = {
  id: number; index: number; of: number; state: string; phase: "building" | "running" | "green" | "failed" | "culprit" | "fixing";
  pr: number | null; prUrl: string | null; members: number[]; minutesLeft: number | null; ciEndsAt: string | null; failedJob: string | null;
  /** When the car was made, and when its CI started (null before). */
  openedAt: string; ciStartedAt: string | null;
  /** The checks on its tip, required ones first, then the others, optional ones last. */
  checks: QueueCheckShape[];
  /** What it waits on now, from its phase and checks (never a stored note), and the same in English for the CLI and MCP. */
  wait: CarWait; waitText: string;
  /** Its timeline, oldest first. A PR the viewer may not see is left out. */
  feed: CarFeedEntry[];
};
/**
 * A check or status on a car's tip. `state`: pending (not started, or waiting for approval), running, passed, failed (also cancelled
 * and timed out) or skipped. `role`: the rules require it, the repo marks it optional, or neither. `url`: its log or details; the
 * train's own CI links to its log page.
 */
export type QueueCheckShape = {
  name: string; role: "required" | "optional" | "other"; state: "pending" | "running" | "passed" | "failed" | "skipped";
  startedAt: string | null; completedAt: string | null; url: string | null;
};
/**
 * What the queued PRs in no car wait for before the next car starts: `now` (the next pass starts it), `quiet` (approvals still
 * arrive) or `hold` (the oldest PR's hold limit) until `until`, `pace` (time between car starts) until `until`, `value` (stacking on
 * the running cars does not pay yet), `slots` (every CI run in use).
 */
export type QueueWaitShape = { kind: "now" | "quiet" | "hold" | "pace" | "value" | "slots" | "repin"; until: string | null };
/** A PR ejected from a car in the last day, with the one-line reason. */
export type QueueEjectedShape = { item: ItemKey; title: string; at: string; reason: string | null };
/** A car that landed: its integration PR, its members and when the default branch moved to its tip. */
export type QueueLandedShape = { id: number; pr: number | null; prUrl: string | null; members: { item: ItemKey; title: string }[]; at: string; feed: CarFeedEntry[] };
/**
 * `GET /api/v2/queue?repo=`: each tracked repo's merge order, its cars, what the PRs in no car wait for (null: none waits), the PRs
 * ejected in the last day and the last landed cars. A repo with nothing queued comes with every list empty.
 */
export type QueueResponse = {
  repos: { repo: string; entries: QueueEntryShape[]; cars: QueueCarShape[]; wait: QueueWaitShape | null; ejected: QueueEjectedShape[]; landed: QueueLandedShape[] }[];
};

// ---- Agents (the Work queue) ---------------------------------------------------------------------------------------------------

export type AgentTask = {
  id: number; item: ItemKey; kind: TaskKind; scope: string | null; pushes: boolean; state: TaskState; title: string | null;
  requestedBy: string | null; createdAt: string; notBefore: string | null; runner: string | null; claimedAt: string | null; turns: number; cost: number;
  /** The newest run's turns that reported no cost (absent: none). */
  costUnreported?: number;
  /** How the newest run or task ended; null while live. */
  outcome: Outcome | null; layer: InfraLayer | null; endedAt: string | null;
};
/** `GET /api/v2/agents`: queued and running tasks, then the newest ended ones. */
export type AgentsResponse = { queued: AgentTask[]; running: AgentTask[]; recent: AgentTask[]; byRunner: { login: string; running: number; cost24h: number; /** Turns of the last 24 h that reported no cost (absent: none). */ costUnreported24h?: number }[] };

// ---- Requests ----------------------------------------------------------------------------------------------------------------------

/**
 * `POST /api/v2/request`: the text a person typed (an answer, a command, free words) for the selected items; request() reads it as on
 * every surface. `head` is the head of the pull request the page showed, `questionId` the question it showed.
 */
export type RequestBody = { items: ItemKey[]; text: string; head?: string; questionId?: number };
export type RequestReply = { result: RequestResult; /** The item's view after the request, when the request named one item. */ item: ItemResponse | null };

/**
 * `POST /api/v2/items/:repo/:n/withdraw` with `{ key }`, the `said` entry's key: the sender (or an operator) withdraws a message
 * whose work waits for a Task Runner. `line` says what was cancelled; a refusal (work already running) is a 409 with its reason.
 */
export type WithdrawReply = { line: string; item: ItemResponse | null };

/** `GET /api/v2/enabled`: whether the new core is on (setting core_v2); the web shows the v2 pages only then. */
export type V2Enabled = { on: boolean };

export type { State, Goal };

// ---- Stats ---------------------------------------------------------------------------------------------------------------------------

/** One task kind's tasks of the last 7 days: how many ended, and how. `infraFailures` counts the tries lost to infrastructure. */
export type StatsTaskKind = { kind: TaskKind; done: number; pushed: number; replied: number; nothing: number; needsDecision: number; failed: number; cancelled: number; infraFailures: number };
/** `GET /api/v2/stats`: the work of the last 7 days over the repos the reader sees. The item numbers of the Stats page are in `GET /api/progress`. */
export type StatsResponse = { now: string; days: number; kinds: StatsTaskKind[]; queued: number; running: number; /** Staff only: the reported cost of the runs; null for other readers. */ cost: number | null; /** Staff only: their turns that reported no cost (absent: none). */ costUnreported?: number };

/**
 * `GET /api/v2/stats/headline?days=7|30`: the period's UTC days from `from`, today last, over the repos the reader sees. `perDay`: PRs
 * merged each day, by AutoCraft (a person started or approved it) and by others. `reviewed`: PRs with a review task that ended in the
 * period; `implemented`: issues whose implement task pushed in the period; `backlog`: open items now; `backlogChange`: items created
 * minus items closed in the period.
 */
export type HeadlineResponse = {
  now: string; days: number; from: string; perDay: { day: string; ours: number; others: number }[];
  merged: number; mergedOurs: number; reviewed: number; implemented: number; backlog: number; backlogChange: number;
};

/** Calls, tokens and reported spend in USD of a group of model calls; `unpriced` counts the calls that reported no cost. */
export type SpendTotals = { calls: number; input: number; output: number; cacheRead: number; cacheWrite: number; usd: number; unpriced: number };
/** One UTC day's spend, with each model's and each step's share (those with spend only, most first). */
export type SpendDay = { day: string; usd: number; calls: number; models: { model: string; usd: number }[]; steps: { step: string; usd: number }[] };
/**
 * `GET /api/v2/stats/cost?days=7|30|90`, operators and maintainers: the model calls that ended since `from` (the start of the UTC day
 * `days - 1` days ago) over the repos the reader sees, per day (split by model and by step), model, step and repo, most spend first.
 * `repo` is null for calls without items.
 */
export type CostResponse = {
  now: string; days: number; from: string; total: SpendTotals; perDay: SpendDay[];
  models: ({ model: string } & SpendTotals)[]; steps: ({ step: string; title: string } & SpendTotals)[]; repos: ({ repo: string | null } & SpendTotals)[];
};
/** `GET /api/v2/stats/rates?window=24h|7d`: model calls per step per UTC hour or day; steps with no call are left out. */
export type RatesResponse = Rates;

// ---- GitHub side of an item ------------------------------------------------------------------------------------------------------

export type GithubComment = { id: string; kind: string | null; author: string | null; at: string | null; body: string; /** A review's verdict. */ reviewState: string | null };
/** `GET /api/v2/items/:repo/:n/github`: the item's text and conversation as GitHub shows them, from the mirror. Empty text for a reader who may not see the item's text. */
export type ItemGithubResponse = { item: ItemKey; url: string | null; author: string | null; body: string; /** The mirror's CI summary of the head; pull requests only. */ ci: string | null; /** The path of the head's AutoCraft CI log, in a public repo whose CI AutoCraft runs. */ ciLog: string | null; comments: GithubComment[] };
