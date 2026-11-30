// Response shapes of the dashboard API on the new core (design 8.3). Every state field comes from `view()` (src/item/view.ts), so
// "why isn't this moving" is `line` on every page. Pages that showed jobs, lanes and plans read `tasks` and `task_runs`.
// Types only; the web app (T2.11) reads this file. It imports contract types and nothing from the old core.
import type { Command, RequestResult } from "../../../commands/contract.ts";
import type { EventKind, Goal, ItemKey, ItemKind, Part, QuestionKind, QuestionOption, State, Talk, Via, View, ViewLabel } from "../../../item/contract.ts";
import type { InfraLayer, Outcome, TaskKind, TaskState } from "../../../task/contract.ts";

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
  /** "outcome", "infra", "stopped" (the session was stopped at its progress limits) or "fault" (AutoCraft's own fault) once ended. */
  end: "outcome" | "infra" | "stopped" | "fault" | null; outcome: Outcome | null; layer: InfraLayer | null;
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
  /** The reader may answer and command in this repo. */
  canAct: boolean;
  /** For a reader who may act: whether a model can read what they write here now (own, opted-in, busy, none), and whether a change can run. */
  talk: Talk | null;
};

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
  /** Task Runners with a live run, with the number of runs. */
  runners: { login: string; runs: number }[];
};

// ---- Queue --------------------------------------------------------------------------------------------------------------------------

export type QueueEntryShape = ItemFacts & {
  item: ItemKey; place: number;
  /** The login the merge runs as; null: the app identity. */
  approver: string | null;
  weight: number; head: string; mode: "direct" | "batch" | null;
  /** CI at the head is fresh: merges at once. */
  fresh: boolean;
  /** The batch the entry waits in, when it has one. */
  batch: number | null;
  redMain: boolean;
  line: string; label: ViewLabel; delayed: boolean;
  /** Staff only: why the last merge call was refused. */
  refused: string | null;
};
/** `GET /api/v2/queue?repo=`: each tracked repo's merge order. */
export type QueueResponse = { repos: { repo: string; entries: QueueEntryShape[] }[] };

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

/** `GET /api/v2/enabled`: whether the new core is on (setting core_v2); the web shows the v2 pages only then. */
export type V2Enabled = { on: boolean };

export type { State, Goal };

// ---- Stats ---------------------------------------------------------------------------------------------------------------------------

/** One task kind's tasks of the last 7 days: how many ended, and how. `infraFailures` counts the tries lost to infrastructure. */
export type StatsTaskKind = { kind: TaskKind; done: number; pushed: number; replied: number; nothing: number; needsDecision: number; failed: number; cancelled: number; infraFailures: number };
/** `GET /api/v2/stats`: the work of the last 7 days over the repos the reader sees. The item numbers of the Stats page are in `GET /api/progress`. */
export type StatsResponse = { now: string; days: number; kinds: StatsTaskKind[]; queued: number; running: number; /** Staff only: the reported cost of the runs; null for other readers. */ cost: number | null; /** Staff only: their turns that reported no cost (absent: none). */ costUnreported?: number };

// ---- GitHub side of an item ------------------------------------------------------------------------------------------------------

export type GithubComment = { id: string; kind: string | null; author: string | null; at: string | null; body: string; /** A review's verdict. */ reviewState: string | null };
/** `GET /api/v2/items/:repo/:n/github`: the item's text and conversation as GitHub shows them, from the mirror. Empty text for a reader who may not see the item's text. */
export type ItemGithubResponse = { item: ItemKey; url: string | null; author: string | null; body: string; /** The mirror's CI summary of the head; pull requests only. */ ci: string | null; comments: GithubComment[] };
