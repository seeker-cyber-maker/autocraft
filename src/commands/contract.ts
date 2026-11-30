// Core v2 contract: maintainer requests (design 6.3, 7). Every surface sends the same request() and reads the same view. A
// command sets intent on the item row, queues a task, or both; nothing else. Types only.
import type { ItemKey, Surface, Talk, View } from "../item/contract.ts";

export type CloseReason = { as: "completed" | "not-planned" } | { as: "duplicate"; of: ItemKey };

/**
 * One command as applied (design 7.1). Commands combine ("fix 1, drop 2, then merge"); a command for several items is
 * applied to each separately.
 */
export type Command =
  | { word: "yes" }
  /** Goal review: the work comes back to the person. "don't merge" and "review only" read as this. */
  | { word: "review" }
  /** `merge`: approved, no full review. `review and merge`: approved, a full review first. */
  | { word: "merge"; fullReview: boolean }
  /** An issue: `implement` gives its PR goal review, `implement and merge` goal merge with a full review. */
  | { word: "implement"; thenMerge: boolean; instructions?: string }
  /** `fix <n…>` plans those parts; `fix-up` (parts omitted) plans every listed part. */
  | { word: "fix"; parts: number[] | null }
  /** A part named by number, or by words from its title. */
  | { word: "drop"; part: number | string }
  /** `fix <instructions>`, `do <instructions>` (form push), `ask <question>` or a message that is a question (form read-only). */
  | { word: "do"; instructions: string; form: "push" | "read-only" }
  | { word: "ask-author"; words?: string }
  | { word: "hold" }
  | { word: "backlog" }
  | { word: "resume" }
  | { word: "close"; reason?: CloseReason }
  | { word: "weight"; weight: number }
  /** `target`: the argument as written (`<pull request> [via <branch>]`, or `off`). */
  | { word: "autorepin"; target?: string }
  /** `target`: the pull request as written; the item goes on without its text link to it (src/deps/links.ts). */
  | { word: "ignore"; target: string }
  | { word: "take" }
  /** Clears the goal; the item is idle (design 7.1). */
  | { word: "release" };

export type CommandWord = Command["word"];

/** Who reads text the parser cannot (design 6.3): the parser, then Jev, then Haiku for what Jev is unsure of. */
export type Reader = "parser" | "jev" | "haiku";

/** Free text read into commands. Ambiguous text runs nothing; AutoCraft replies with what it understood. */
export type Reading =
  | { kind: "commands"; commands: Command[]; items: ItemKey[]; reader: Reader; score?: number }
  | { kind: "ambiguous"; understood: string; rest: string; reply: string };

/** The person who sent a request, as the surface identified them. */
export type Actor = { login: string; githubId: number | null };

export type Request = {
  actor: Actor;
  /** The item the text was written on (a GitHub comment's item, the dashboard's open item); null on a list or a bare slash command. */
  on: ItemKey | null;
  /** Selected rows of a list, or items named in the text; empty means `on`. */
  items: ItemKey[];
  text: string;
  via: Surface;
  /** Where a reply goes back on the surface (a Discord interaction, a comment id). */
  replyTo?: string;
  /** The sender's keyed hash on the reply surface (Discord): a late reply's thread follow records it, for a deletion request. */
  replyAuthor?: string;
  /** The question the text answers, when the surface knows it. */
  questionId?: number;
  /** The pull request's head the person saw: the head the comment was written at, or the head of the dashboard's view. */
  head?: string;
  /** When the person sent the text (a comment's created_at, a Discord interaction); request() stamps its events with it, else the wall clock. */
  at?: string;
};

export type RefusedCode = "not-signed-in" | "no-write-access" | "not-tracked" | "not-found" | "already-answered" | "not-applicable" | "core-off" | "no-runner";

/** One item's result. `line` is the same one-line confirmation (or refusal) on every surface. */
export type ItemResult =
  | { item: ItemKey; ok: true; commands: Command[]; line: string; view: View }
  | { item: ItemKey; ok: false; code: RefusedCode; line: string };

/**
 * `said`: the event key of what the person said on the item (`item_events.event_key` of the command, answer, message or note),
 * which the item's log shows as their `said` entry.
 */
export type RequestResult =
  | { kind: "applied"; said: string; reading: Extract<Reading, { kind: "commands" }>; items: ItemResult[] }
  | { kind: "ambiguous"; reading: Extract<Reading, { kind: "ambiguous" }>; line: string }
  | { kind: "refused"; code: RefusedCode; line: string }
  /**
   * The text needs a model reading, which runs after the request returned (a surface with `replyLater`): the message is on each
   * item at once (item event `message` under `said`), and the reading's result follows on the item's live topic as a `reply`
   * event to `said`.
   */
  | { kind: "waiting"; said: string; talk: Talk; line: string }
  /** A note (`@login …`): shown on the item and sent to the people it names; nothing runs. */
  | { kind: "noted"; said: string; to: string[]; line: string };
