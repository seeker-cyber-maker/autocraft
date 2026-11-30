// request(): the one function every surface calls (design 7.3): identify and authorise the actor, read the text into
// commands, apply them as events, return the confirmation line and the item view. Refuses with core-off while core_v2 is off.
// It has no rule of its own for any surface: each caller declares what its surface does (RequestOptions), and `via` is only
// recorded.
//
// Reading (design 6.3): what the text is without a model comes from classifyText (classify.ts): a note, `ask <question>` and
// `do <instructions>`, the parser's plain commands, or text only a model can read. That text goes to Jev's choice, and Haiku
// reads what Jev is unsure of (read.ts readCommandWith). A reading runs only when Jev scores it as exactly what the text asks;
// anything else runs nothing and the reply says what was understood. A command for several items is applied to each
// separately. On an item with an open question the commands are its answer, unless they only set the weight, park the item,
// take it over or ask about it.
//
// A surface that takes a late reply (`replyLater`) never waits on a model: text that needs a reading is recorded on each item
// as a `message` at once, and a `read` job keyed by the message reads it (readMessage); its outcome is a `reply` event on each
// item, and one reply for the whole message goes back to the surface's reply target. No surface refuses free text because no
// Task Runner is connected: Jev reads first, and only a reading that needs Haiku with no Task Runner free ends as a proposal
// that runs nothing, with that reason. On a surface that takes notes, a message that starts with a person's @login is a note
// to them: shown on the item, sent to them and put in their inbox, never run, and it needs no runner.
import { createHash, randomUUID } from "node:crypto";
import type { Db } from "../db/index.ts";
import { t } from "../i18n/index.ts";
import { canActMany, permKey, PERM_READ_TTL } from "../data/access/index.ts";
import { loadTrackedRepos, setting, SETTINGS } from "../data/control/index.ts";
import { addNotes, eventApplied, loadMessage, saidEventOf, noteAudience, questionsOf, loadQuestion } from "../data/item/index.ts";
import { enqueueJobs } from "../data/jobs/index.ts";
import { loadQuiet } from "../data/security/index.ts";
import { actRefusal } from "../github/identity.ts";
import { mentionNames } from "../github/slugs.ts";
import { ownedBy } from "../owners.ts";
import { loadFacts } from "../item/facts.ts";
import { taskRoute } from "../item/next.ts";
import { reduceItem } from "../item/reduce.ts";
import { loadRouteView, ownRunner, talkFor } from "../runner/core-route.ts";
import { view } from "../item/view.ts";
import { itemId, type By, type Facts, type ItemEvent, type ItemKey, type Part, type Question, type Reduced, type ReplyLine, type RunnerFacts, type RunnerWhy, type Surface, type Talk, type View } from "../item/contract.ts";
import type { CommandPart, Parsed } from "./parsed.ts";
import { answersQuestion, applicable, applyCommands } from "./apply.ts";
import type { Command, ItemResult, Reader, Reading, RefusedCode, Request, RequestResult } from "./contract.ts";
import { classifyText, type Classified } from "./classify.ts";
import { parse, withoutMention } from "./parse.ts";
import { readCommandWith, readingRuns, READ_BACKGROUND_WAIT_MS, READ_TAKE_WAIT_MS, READ_WAIT_MS, within, type ReadContext, type ReadDeps, type ReadText } from "./read.ts";
import type { ChoiceItem } from "./read-choice.ts";
import type { ReadItem } from "./read-ask.ts";
import { partsMatching } from "./parts.ts";

/** The data request() reads and the reducer it hands events to; tests replace them. */
export type RequestStore = {
  enabled(db: Db): Promise<boolean>;
  tracked(db: Db): Promise<ReadonlySet<string>>;
  facts(db: Db, item: ItemKey, now: string): Promise<Facts | null>;
  question(db: Db, id: number): Promise<Question | null>;
  questions(db: Db, item: ItemKey): Promise<Question[]>;
  quiet(db: Db, items: ItemKey[]): Promise<ReadonlySet<string>>;
  /** Why the actor may not send commands on the repo, or null. */
  refusal(db: Db, login: string, repo: string, canWrite: ((repo: string) => Promise<boolean>) | undefined): Promise<{ code: RefusedCode; line: string } | null>;
  reduce(db: Db, event: ItemEvent): Promise<Reduced>;
  view(db: Db, item: ItemKey): Promise<View | null>;
  /**
   * Whether the sender's `do` of this form on the repo can run now (core-route.ts ownRunner): on their own Task Runner, or a
   * question on another user's Interactive slots unless the item is quiet; and why not.
   */
  ownRunner(db: Db, login: string, repo: string, form: "push" | "read-only", quiet: boolean): Promise<RunnerFacts>;
  /** Whether a model can read the sender's message on the items now (core-route.ts talkFor). */
  talk(db: Db, login: string, items: ItemKey[]): Promise<Talk>;
  /** Which of the people a note names it may reach on the repo (notes.ts noteAudience), and who it may not. */
  audience(db: Db, repo: string, logins: readonly string[], quiet: boolean): Promise<{ to: string[]; refused: string[] }>;
  /** Stores a note's rows, one per person it names. */
  note(db: Db, n: { item: ItemKey; from: string; to: readonly string[]; text: string; at: string }): Promise<void>;
  /** Queues the `read` job of the message stored under `key`, on its first item. */
  queueReading(db: Db, m: { item: ItemKey; key: string }): Promise<void>;
  /** The message stored under `key` on the item, or null. */
  message(db: Db, item: ItemKey, key: string): Promise<Extract<ItemEvent, { kind: "message" }> | null>;
  /** Whether the item has an event under `key`. */
  applied(db: Db, item: ItemKey, key: string): Promise<boolean>;
  /** What the person's command or answer under `key` on the item came to (its line, whether it ran), or null when there is none. */
  said(db: Db, item: ItemKey, key: string): Promise<{ line: string | null; ran: boolean } | null>;
  /** Runs `fn` in one write transaction. */
  write<T>(db: Db, fn: () => Promise<T>): Promise<T>;
  /** The app's mention names, for a reading that runs without its surface. */
  slug(db: Db): Promise<readonly string[]>;
};

export type RequestOptions = {
  /** The surface's live write check of the sender (a GitHub comment's permission, the dashboard user's); else the cached permission. */
  canWrite?: (repo: string) => Promise<boolean>;
  /** The app's mention names: a leading `@<slug>` is not part of the command. */
  slug?: string | readonly string[];
  /** The model readers; false reads with the parser only. */
  readers?: ReadDeps | false;
  now?: () => string;
  store?: Partial<RequestStore>;
  /**
   * The surface shows a reply that comes after the request returned (the dashboard's item log, a Discord reply): text that needs
   * a model reading is recorded at once and read by a `read` job. Without it the request waits for the reading.
   */
  replyLater?: boolean;
  /** The surface takes notes: a text that starts with a person's @login is a note to them. */
  notes?: boolean;
  /** The text was written in an item's chat: text the parser reads as nothing that holds a question mark is a question to the model. */
  chatItem?: boolean;
  /**
   * The sender waits for the outcome: a `do` whose runner route (taskRoute, as queuedHold reads it) cannot take it soon is refused
   * at once instead of waiting on the item for a runner.
   */
  refuseWithoutRunner?: boolean;
  /** The longest the request waits for a model reading (READ_WAIT_MS by default). */
  readWaitMs?: number;
};

const refusalLines: Record<string, (login: string, repo: string) => string> = {
  "no-login": (login) => t("{login} has no AutoCraft login. Sign in to AutoCraft to send commands.", { login }),
  "no-role": () => t("Only maintainers and operators send commands to AutoCraft."),
  "no-write": (login, repo) => t("{login} has no write access to {repo}.", { login, repo }),
  "box-identity": () => t("Commands wait until AutoCraft acts on GitHub as the person, through the GitHub App."),
};

const STORE: RequestStore = {
  enabled: async (db) => SETTINGS.coreV2.read(await setting(db, SETTINGS.coreV2.name)),
  tracked: async (db) => new Set((await loadTrackedRepos(db)).keys()),
  facts: loadFacts,
  question: loadQuestion,
  questions: questionsOf,
  quiet: async (db, items) => loadQuiet(db, items.map((i) => itemId(i))),
  refusal: async (db, login, repo, canWrite) => {
    const cached = async (r: string): Promise<boolean> =>
      (await canActMany(db, [{ login, repo: r }], { identity: "app", mode: "cached", maxAgeMs: PERM_READ_TTL })).get(permKey(login, r))?.ok === true;
    const why = await actRefusal(db, { login, canWrite: canWrite ?? cached }, repo);
    if (!why) return null;
    return { code: why === "no-login" ? "not-signed-in" : "no-write-access", line: refusalLines[why]!(login, repo) };
  },
  reduce: reduceItem,
  view,
  ownRunner: async (db, login, repo, form, quiet) => ownRunner(await loadRouteView(db, Date.now()), login, repo, "do", form, { quiet }),
  talk: talkFor,
  audience: noteAudience,
  note: addNotes,
  queueReading: async (db, m) => {
    await enqueueJobs(db, [{ step: READ_STEP, params: { repo: m.item.repo, number: m.item.number, message: m.key.slice(MESSAGE_PREFIX.length), lane: "approved" }, repo: m.item.repo, by: "core" }]);
  },
  message: loadMessage,
  applied: eventApplied,
  said: saidEventOf,
  write: async (db, fn) => await db.write(fn),
  slug: mentionNames,
};

/** The job step that reads a message (src/runner/steps.ts `read`), and the prefix of a message's event key before its id. */
export const READ_STEP = "read";
export const MESSAGE_PREFIX = "message:";

/** Why a sender's change cannot run: it runs only on their own Task Runner (design 7.2). */
const NO_CHANGE_LINES: Partial<Record<RunnerWhy, () => string>> = {
  offline: () => t("Nothing runs: changes run on your own Task Runner, and none of yours is connected. Connect a Task Runner to have changes made."),
  "quota-held": () => t("Nothing runs: changes run on your own Task Runner, and yours is at its usage limit."),
  "login-refresh": () => t("Nothing runs: changes run on your own Task Runner, and yours is renewing its model login. Send it again in a few minutes."),
  "no-model": () => t("Nothing runs: changes run on your own Task Runner, and yours offers no model they need."),
};
/** Why a sender's question cannot run: neither their own Task Runner nor another user's Interactive slots can take it. */
const NO_ANSWER_LINES: Partial<Record<RunnerWhy, () => string>> = {
  offline: () => t("Nothing runs: none of your Task Runners is connected, and no other Task Runner takes questions here. Connect a Task Runner to ask the model."),
  "quota-held": () => t("Nothing runs: your Task Runner is at its usage limit, and no other Task Runner takes questions here."),
  "login-refresh": () => t("Nothing runs: your Task Runner is renewing its model login, and no other Task Runner takes questions here. Send it again in a few minutes."),
  "no-model": () => t("Nothing runs: your Task Runner offers no model questions need, and no other Task Runner takes questions here."),
};
const noRunnerLine = (form: "push" | "read-only", why: RunnerWhy | undefined): string =>
  (why && (form === "push" ? NO_CHANGE_LINES : NO_ANSWER_LINES)[why]?.())
    ?? (form === "push" ? t("Nothing runs: changes run on your own Task Runner, and yours is not ready.") : t("Nothing runs: no Task Runner can answer questions here now."));
const noReaderLine = (): string =>
  t("Nothing runs: reading this message needs a Task Runner, and none was free to read it. Commands such as merge or hold run without one.");


const refOf = (k: ItemKey): string => `${k.repo}#${k.number}`;
const sameItem = (a: ItemKey, b: ItemKey): boolean => a.repo === b.repo && a.number === b.number;

/** The tracked repo a written name (`name` or `owner/name`) is, or null. */
function trackedRepo(tracked: ReadonlySet<string>, written: string): string | null {
  const [owner, name] = written.includes("/") ? written.split("/", 2) as [string, string] : [null, written];
  if (!tracked.has(name)) return null;
  return owner === null || ownedBy(name, owner) ? name : null;
}

/**
 * The parser's reading as commands. A fix's words that name one open part of the item fix that part; other words are
 * instructions, run as a `do` task. `review` beside `merge` is `review and merge`; `implement` beside it is `implement and merge`.
 */
export function commandsOf(p: Exclude<Parsed, { kind: "ambiguous" }>, o: { repo: string; parts: readonly Part[] | null }): Command[] {
  if (p.kind === "yes") return [{ word: "yes" }, ...(p.weight === undefined ? [] : [{ word: "weight", weight: p.weight } as const])];
  const words = new Set(p.parts.map((x) => x.word));
  const out: Command[] = p.yes ? [{ word: "yes" }] : [];
  let fix: Extract<Command, { word: "fix" }> | null = null;
  const fixPart = (n: number): void => {
    if (!fix) out.push(fix = { word: "fix", parts: [] });
    if (fix.parts && !fix.parts.includes(n)) fix.parts.push(n);
  };
  for (const x of p.parts as CommandPart[]) {
    switch (x.word) {
      case "review": if (!words.has("merge")) out.push({ word: "review" }); break;
      case "no-merge": if (!words.has("review")) out.push({ word: "review" }); break;
      case "merge": if (!words.has("implement")) out.push({ word: "merge", fullReview: words.has("review") }); break;
      case "implement": out.push({ word: "implement", thenMerge: words.has("merge"), ...(x.args ? { instructions: x.args } : {}) }); break;
      case "fix-up": out.push({ word: "fix", parts: null }); break;
      case "fix": {
        if (typeof x.part === "number") { fixPart(x.part); break; }
        const found = o.parts ? partsMatching(o.parts, x.part, ["planned", "listed"]) : [];
        if (found.length === 1) fixPart(found[0]!.n);
        else out.push({ word: "do", instructions: x.text ?? x.part, form: "push" });
        break;
      }
      case "drop": out.push({ word: "drop", part: x.part }); break;
      case "ask-author": out.push({ word: "ask-author", ...(x.args ? { words: x.args } : {}) }); break;
      case "close":
        out.push(x.reason
          ? { word: "close", reason: x.reason.as === "duplicate" ? { as: "duplicate", of: { repo: x.reason.of.repo?.split("/").pop() ?? o.repo, number: x.reason.of.number } } : { as: x.reason.as } }
          : { word: "close" });
        break;
      case "weight": out.push({ word: "weight", weight: x.weight }); break;
      case "autorepin": {
        const c: Command = { word: "autorepin" };
        if (x.args) Object.assign(c, { target: x.args });
        out.push(c);
        break;
      }
      case "ignore": if (x.args) out.push({ word: "ignore", target: x.args }); break;
      case "backlog": case "hold": case "resume": case "take": case "release": out.push({ word: x.word }); break;
    }
  }
  return out;
}

const ambiguousReply = (p: Extract<Parsed, { kind: "ambiguous" }>, text: string): string =>
  p.understood
    ? t("I read “{understood}”, but not “{rest}”. Nothing runs: send it again in other words.", { understood: p.understood, rest: p.rest })
    : t("I could not read “{rest}” as a command. Nothing runs.", { rest: (p.rest || text).slice(0, 200) });

/** What the readers see of one item, from its facts (read.ts ReadContext). */
function readItemOf(f: Facts, veiled: boolean): { read: ReadItem; choice: ChoiceItem } {
  const row = f.row;
  const q = f.question?.state === "open" ? f.question : null;
  const parts = veiled ? [] : row.parts.filter((p) => p.state === "planned" || p.state === "listed").map((p) => ({ n: p.n, title: p.title }));
  return {
    read: { ref: refOf(f.item), kind: row.kind === "pr" ? "pull request" : "issue", work: row.goal === null ? "not started" : row.state, ...(q && !veiled ? { question: q.text, parts } : {}) },
    choice: {
      kind: row.kind, live: row.goal !== null && row.state !== "merged" && row.state !== "closed", held: row.parked !== null, approved: row.approved !== null,
      rec: q ? { text: veiled ? null : q.text, merges: q.recommendation.some((c) => c.word === "merge") } : null, parts: q ? parts : [],
    },
  };
}


type Target = { key: ItemKey; facts: Facts };

const classifyOf = (text: string, o: RequestOptions, repo: string | undefined): Classified =>
  classifyText(text, { ...(o.slug ? { slug: o.slug } : {}), ...(repo ? { repo } : {}), chat: o.chatItem === true, notes: o.notes === true });

/** The model reading of text the parser could not read, on the targets; null when no reader gave one in time. */
async function modelReading(db: Db, req: Request, s: RequestStore, o: RequestOptions, targets: Target[], waits?: Pick<ReadText, "waitMs" | "takeWaitMs">): Promise<Reading> {
  const plainReply = (p: Extract<Parsed, { kind: "ambiguous" }>): Reading => ({ kind: "ambiguous", understood: p.understood, rest: p.rest, reply: ambiguousReply(p, req.text) });
  const parsed = parse((o.slug ? withoutMention(req.text, o.slug) : req.text).trim(), targets[0] ? { repo: targets[0].key.repo } : {});
  const fallback = plainReply(parsed.kind === "ambiguous" ? parsed : { kind: "ambiguous", understood: "", rest: req.text });
  if (o.readers === false || !targets.length) return fallback;
  const quiet = await s.quiet(db, targets.map((x) => x.key));
  const seen = targets.map((x) => readItemOf(x.facts, quiet.has(itemId(x.key))));
  const read: ReadText = {
    text: req.text, own: targets.map((x) => x.key), named: req.on === null && !req.items.length,
    waitMs: o.readWaitMs ?? READ_WAIT_MS, ...waits,
    parse: { repo: targets[0]!.key.repo, ...(o.slug ? { slug: o.slug } : {}) }, ...(o.readers ? { deps: o.readers } : {}),
  };
  const ctx: ReadContext = { ask: { ref: refOf(targets[0]!.key), message: req.text, items: seen.map((x) => x.read) }, quiet: quiet.size > 0, choice: seen.map((x) => x.choice), asks: true };
  const out = await within(read.waitMs!, readCommandWith(db, req.actor.login, read, ctx));
  const reading = out?.reading ?? null;
  // Jev was unsure and no Task Runner was free for Haiku: nothing runs, and the reply says why.
  const noRunner = out?.noRunner === true;
  if (!reading) return noRunner ? { kind: "ambiguous", understood: "", rest: req.text, reply: noReaderLine() } : fallback;
  const reader: Reader = reading.source;
  if (readingRuns(reading, read)) {
    if (reading.asks) return { kind: "commands", commands: [{ word: "do", instructions: req.text.trim(), form: "read-only" }], items: [], reader, score: reading.score };
    if (reading.parsed.kind !== "ambiguous") {
      const one = targets.length === 1 ? targets[0]!.facts.row.parts : null;
      return { kind: "commands", commands: commandsOf(reading.parsed, { repo: targets[0]!.key.repo, parts: one }), items: [], reader, score: reading.score };
    }
  }
  const proposed = reading.asks ? `ask ${req.text.trim().slice(0, 200)}` : reading.command;
  const reply = noRunner
    ? t("I read this as `{command}`, but no Task Runner was free to read it more closely. Nothing runs: send `{command}` to run it.", { command: proposed })
    : reading.also && reading.also !== proposed
    ? t("I read this as `{command}`, or perhaps `{also}`. Nothing runs: send the one you mean.", { command: proposed, also: reading.also })
    : t("I read this as `{command}`. Nothing runs: send `{command}` to run it.", { command: proposed });
  return { kind: "ambiguous", understood: proposed, rest: req.text, reply };
}

/** Reads the text: the parser for plain commands, Jev for the rest, Haiku for what Jev is unsure of (design 6.3). */
export async function readText(db: Db, req: Request, o: RequestOptions = {}): Promise<Reading> {
  const s = { ...STORE, ...o.store };
  const now = o.now?.() ?? new Date().toISOString();
  const tracked = await s.tracked(db);
  const targets: Target[] = [];
  for (const k of req.items.length ? req.items : req.on ? [req.on] : []) {
    const repo = trackedRepo(tracked, k.repo);
    const facts = repo ? await s.facts(db, { repo, number: k.number }, now) : null;
    if (facts) targets.push({ key: facts.item, facts });
  }
  return await readTargets(db, req, s, o, targets);
}

async function readTargets(db: Db, req: Request, s: RequestStore, o: RequestOptions, targets: Target[], waits?: Pick<ReadText, "waitMs" | "takeWaitMs">): Promise<Reading> {
  const repo = targets[0]?.key.repo ?? req.on?.repo;
  const plain = classifyOf(req.text, { ...o, notes: false }, repo);
  if (plain.kind === "do") return { kind: "commands", commands: [{ word: "do", instructions: plain.instructions, form: plain.form }], items: [], reader: "parser" };
  if (plain.kind === "parsed") {
    const one = targets.length === 1 ? targets[0]!.facts.row.parts : null;
    const items = plain.items.map((i) => ({ repo: i.repo.split("/").pop()!, number: i.number }));
    return { kind: "commands", commands: commandsOf(plain.parsed, { repo: repo ?? "", parts: one }), items, reader: "parser" };
  }
  return await modelReading(db, req, s, o, targets, waits);
}

/** The refusal of a whole request: nothing to act on, or every item refused (the first item's code, every item's line). */
const refused = (code: RefusedCode, line: string): RequestResult => ({ kind: "refused", code, line });

/** A yes, or a request naming a question, that has no open question to answer: why, or null when it does. */
async function questionRefusal(db: Db, s: RequestStore, req: Request, f: Facts, commands: Command[]): Promise<{ code: RefusedCode; line: string } | null> {
  const open = f.question?.state === "open" ? f.question : null;
  const gone = (q: Question): { code: RefusedCode; line: string } | null => {
    if (q.state === "answered" && q.answer) return { code: "already-answered", line: t("{login} answered this question already. Send hold to stop the work on {ref}.", { login: q.answer.by.login, ref: refOf(f.item) }) };
    if (q.state === "withdrawn") return { code: "not-applicable", line: t("That question on {ref} was withdrawn: {why}.", { ref: refOf(f.item), why: q.withdrawn?.why ?? "" }) };
    return null;
  };
  if (req.questionId !== undefined && open?.id !== req.questionId && answersQuestion(commands)) {
    const asked = await s.question(db, req.questionId);
    const why = asked ? gone(asked) : null;
    if (why) return why;
  }
  if (!open && !f.row.parked && commands.some((c) => c.word === "yes")) {
    const last = (await s.questions(db, f.item)).at(-1);
    return (last && gone(last)) ?? { code: "not-applicable", line: t("There is no open question on {ref} to answer.", { ref: refOf(f.item) }) };
  }
  return null;
}

/** The event key of what a person said: the surface's reply target when it has one (a replayed request applies once), else a new one. */
const saidKey = (req: Request, fresh: string): string => (req.replyTo ? `request:${req.via}:${req.replyTo}` : `${fresh}:${randomUUID()}`);

/**
 * The id in a message's event key (a `read` job's `message` param, RUN_ID): derived from the surface's reply target when it has
 * one, so a replayed message (a gateway resume, a restart, a second replica) is the same message; else a new one.
 */
const messageId = (req: Request): string =>
  req.replyTo ? `m-${createHash("sha256").update(`${req.via}:${req.replyTo}`).digest("hex").slice(0, 40)}` : randomUUID();

export async function request(db: Db, req: Request, o: RequestOptions = {}): Promise<RequestResult> {
  const s = { ...STORE, ...o.store };
  if (!await s.enabled(db)) return refused("core-off", t("AutoCraft's new core is not switched on yet."));
  const login = req.actor.login;
  if (!login) return refused("not-signed-in", t("Sign in to AutoCraft to send commands."));
  const now = req.at ?? o.now?.() ?? new Date().toISOString();
  const by: By = { login, at: now, via: req.via };

  const first = classifyOf(req.text, o, req.on?.repo);
  if (first.kind === "note") return await noteOn(db, req, s, o, first.to, by);

  // The items: a list in the text, else the selected rows, else the item the text was written on.
  const tracked = await s.tracked(db);
  const written = first.kind === "parsed" && first.items.length ? first.items : req.items.length ? req.items : req.on ? [req.on] : [];
  if (!written.length) return refused("not-found", t("Name the item: write the command on it, or list it after a colon (merge: repo#12)."));
  const results: ItemResult[] = [];
  const targets: Target[] = [];
  for (const w of written) {
    const repo = trackedRepo(tracked, w.repo);
    const key = { repo: repo ?? w.repo.split("/").pop()!, number: w.number };
    if (targets.some((x) => sameItem(x.key, key)) || results.some((x) => sameItem(x.item, key))) continue;
    if (!repo) { results.push({ item: key, ok: false, code: "not-tracked", line: t("AutoCraft does not track {repo}.", { repo: w.repo }) }); continue; }
    const no = await s.refusal(db, login, repo, o.canWrite);
    if (no) { results.push({ item: key, ok: false, ...no }); continue; }
    const facts = await s.facts(db, key, now);
    if (!facts) { results.push({ item: key, ok: false, code: "not-found", line: t("AutoCraft has no record of {ref}.", { ref: refOf(key) }) }); continue; }
    targets.push({ key, facts });
  }
  if (!targets.length) return refused((results[0] as Extract<ItemResult, { ok: false }>).code, results.map((x) => x.line).join(" "));

  // A surface that takes a late reply never waits on a model reading: the message is recorded now and its `read` job reads it.
  if (o.replyLater && o.readers !== false && classifyOf(req.text, { ...o, notes: false }, targets[0]!.key.repo).kind === "ambiguous") {
    const talk = await s.talk(db, login, targets.map((x) => x.key));
    const key = `${MESSAGE_PREFIX}${messageId(req)}`;
    const first = targets[0]!.key;
    // The first item's message holds what the reading needs besides the text.
    const needs = {
      ...(targets.length > 1 ? { items: targets.map((x) => x.key) } : {}), ...(req.replyTo ? { replyTo: req.replyTo } : {}), ...(req.replyAuthor ? { replyAuthor: req.replyAuthor } : {}),
      ...(req.questionId !== undefined ? { questionId: req.questionId } : {}), ...(req.head ? { head: req.head } : {}),
    };
    // The messages and their job in one write; a message recorded already (a replayed request) is not recorded or queued again.
    await s.write(db, async () => {
      if (await s.applied(db, first, key)) return;
      for (const [i, x] of targets.entries()) await s.reduce(db, { item: x.key, at: now, key, kind: "message", by, text: req.text, ...(i === 0 ? needs : {}) });
      await s.queueReading(db, { item: first, key });
    });
    const line = talk.state === "busy"
      ? t("Waiting for a Task Runner to read this: {n} calls ahead of yours.", { n: talk.ahead ?? 0 })
      : t("Reading your message.");
    return { kind: "waiting", said: key, talk, line };
  }

  return await applyReading(db, req, by, s, o, targets, results, await readTargets(db, req, s, o, targets), now, saidKey(req, "said"));
}

/**
 * The `read` job of a message (MessageEvent): reads it with the longer waits nobody is held by, applies it as request() would
 * have, and answers with a `reply` event to the message on each item; the first item's reply carries every item's line to the
 * surface's reply target, which gets one reply for the message. A reading that throws is answered too. A message answered
 * already is not read again, and one whose reading applied before the job stopped (a `read:<key>` event) is answered with what
 * it applied and not read again, so a job that resumes after a restart applies it once.
 */
export async function readMessage(db: Db, m: { item: ItemKey; key: string }, o: RequestOptions = {}): Promise<string> {
  const s = { ...STORE, ...o.store };
  const msg = await s.message(db, m.item, m.key);
  if (!msg) return `${m.key}: no such message`;
  if (await s.applied(db, m.item, `reply:${m.key}`)) return `${m.key}: answered already`;
  const items = msg.items?.length ? msg.items : [m.item];
  const req: Request = {
    actor: { login: msg.by.login, githubId: null }, on: items.length === 1 ? items[0]! : null, items, text: msg.text, via: msg.by.via as Surface,
    ...(msg.replyTo ? { replyTo: msg.replyTo } : {}), ...(msg.questionId !== undefined ? { questionId: msg.questionId } : {}), ...(msg.head ? { head: msg.head } : {}),
  };
  const opts: RequestOptions = { ...o, slug: o.slug ?? await s.slug(db), refuseWithoutRunner: true, chatItem: false };
  const now = o.now?.() ?? new Date().toISOString();
  const targets: Target[] = [];
  for (const key of items) {
    const facts = await s.facts(db, key, now);
    if (facts) targets.push({ key, facts });
  }
  const said = `read:${m.key}`;
  let lines: ReplyLine[];
  let command: string | undefined;
  const before = await Promise.all(targets.map(async (x) => ({ item: x.key, was: await s.said(db, x.key, said) })));
  if (before.some((x) => x.was)) {
    // The reading applied before the job stopped: its events say what ran.
    lines = before.map((x) => ({ item: x.item, line: x.was?.line ?? t("Nothing ran on {ref}.", { ref: refOf(x.item) }), ran: x.was?.ran === true }));
  } else {
    try {
      const reading = await readTargets(db, req, s, opts, targets, { waitMs: READ_BACKGROUND_WAIT_MS, takeWaitMs: READ_BACKGROUND_WAIT_MS - READ_TAKE_WAIT_MS });
      // The items as they are once read: the reading took a while.
      const at = o.now?.() ?? new Date().toISOString();
      const fresh = await Promise.all(targets.map(async (x) => ({ key: x.key, facts: (await s.facts(db, x.key, at)) ?? x.facts })));
      const r = await applyReading(db, req, { ...msg.by, at }, s, opts, fresh, [], reading, at, said);
      // A question is answered where it was asked: its reply follows nothing.
      if (r.kind === "applied" && !r.reading.commands.every((c) => c.word === "do" && c.form === "read-only")) command = r.reading.commands.map((c) => c.word).join(", ");
      lines = targets.map((x) => {
        const one = r.kind === "applied" ? r.items.find((i) => sameItem(i.item, x.key)) : undefined;
        return { item: x.key, line: (r.kind === "applied" ? one?.line : r.line) || t("Nothing runs."), ran: one?.ok === true };
      });
    } catch (e) {
      console.log(`request: the reading of ${m.key} failed: ${e instanceof Error ? e.message : String(e)}`);
      lines = targets.map((x) => ({ item: x.key, line: t("AutoCraft could not read this message. Nothing runs: send it again."), ran: false }));
    }
  }
  const at = o.now?.() ?? new Date().toISOString();
  // One reply on the surface for the whole message, from the first item.
  const replyTo = msg.replyTo
    ? { via: msg.by.via, ref: msg.replyTo, items: lines, ...(command ? { follow: { login: msg.by.login, command, ...(msg.replyAuthor ? { author: msg.replyAuthor } : {}) } } : {}) }
    : undefined;
  for (const [i, x] of lines.entries()) {
    await s.reduce(db, { item: x.item, at, key: `reply:${m.key}`, kind: "reply", to: m.key, text: x.line, ...(i === 0 && replyTo ? { replyTo } : {}) });
  }
  return `${m.key}: read on ${targets.length} item${targets.length === 1 ? "" : "s"}`;
}

/** A note on one item: stored for the people it names who may read the item (their inbox and a notice), shown in the item's history, never run. */
async function noteOn(db: Db, req: Request, s: RequestStore, o: RequestOptions, named: string[], by: By): Promise<RequestResult> {
  const items = req.on ? [req.on] : req.items;
  if (items.length !== 1) return refused("not-applicable", t("A note to a person is written on one item."));
  const tracked = await s.tracked(db);
  const repo = trackedRepo(tracked, items[0]!.repo);
  if (!repo) return refused("not-tracked", t("AutoCraft does not track {repo}.", { repo: items[0]!.repo }));
  const item = { repo, number: items[0]!.number };
  const no = await s.refusal(db, by.login, repo, o.canWrite);
  if (no) return refused(no.code, no.line);
  if (!await s.facts(db, item, by.at)) return refused("not-found", t("AutoCraft has no record of {ref}.", { ref: refOf(item) }));
  // A note reaches only people who may read the item: never a login outside AutoCraft or the repo, nor a viewer on a quiet item.
  const audience = await s.audience(db, repo, named, (await s.quiet(db, [item])).size > 0);
  const people = (logins: readonly string[]): string => logins.map((x) => `@${x}`).join(", ");
  const cannot = audience.refused.length ? t("{people} cannot read {ref}, so it does not go to them.", { people: people(audience.refused), ref: refOf(item) }) : "";
  const to = audience.to;
  if (!to.length) return refused("not-applicable", `${cannot} ${t("Nothing is sent.")}`);
  await s.note(db, { item, from: by.login, to, text: req.text, at: by.at });
  const said = saidKey(req, "note");
  await s.reduce(db, { item, at: by.at, key: said, kind: "note", by, text: req.text, to });
  return { kind: "noted", said, to, line: [t("Sent to {people}. AutoCraft runs nothing for a note.", { people: people(to) }), cannot].filter(Boolean).join(" ") };
}

/**
 * Applies a reading to the targets, as request() does; `results` holds the items refused before the reading. `said` is the key
 * of each item's command or answer event.
 */
async function applyReading(db: Db, req: Request, by: By, s: RequestStore, o: RequestOptions, targets: Target[], results: ItemResult[], reading: Reading, now: string, said: string): Promise<RequestResult> {
  const login = by.login;
  if (reading.kind === "ambiguous") {
    // An ambiguous answer runs nothing; it is kept in the history of the question it was meant for.
    for (const x of targets) {
      const q = x.facts.question?.state === "open" ? x.facts.question : null;
      if (q) await s.reduce(db, { item: x.key, at: now, key: said, kind: "answer", by, questionId: q.id, text: req.text, commands: null });
    }
    return { kind: "ambiguous", reading, line: reading.reply };
  }

  const note = reading.reader === "parser" ? "" : ` ${t("Read from your words as {commands}.", { commands: reading.commands.map((c) => c.word).join(", ") })}`;
  const asks = reading.commands.filter((c): c is Extract<Command, { word: "do" }> => c.word === "do");
  const checkRunner = asks.length > 0 && o.refuseWithoutRunner === true;
  const quiet = checkRunner ? await s.quiet(db, targets.map((x) => x.key)) : new Set<string>();
  for (const { key, facts } of targets) {
    const row = facts.row;
    const no = await questionRefusal(db, s, req, facts, reading.commands);
    if (no) { results.push({ item: key, ok: false, ...no }); continue; }
    if (checkRunner) {
      // The route the task would wait on (queuedHold's): a question whose Interactive slots are all in use waits for one; a change
      // waits for nothing but the sender's own runner.
      const form = asks.some((c) => c.form === "push") ? "push" : "read-only";
      const own = await s.ownRunner(db, login, key.repo, form, quiet.has(itemId(key)));
      const { route } = taskRoute({ kind: "do", requestedBy: by }, { ownRunners: { [login]: own }, runner: facts.runner ?? {} });
      if (!route?.ready && route?.why !== "busy") { results.push({ item: key, ok: false, code: "no-runner", line: noRunnerLine(form, route?.why) }); continue; }
    }
    const linked = (facts.links?.waitsOn ?? []).map((l) => ({ item: l.item, head: l.head }));
    const ok = applicable(row, reading.commands, linked);
    if (!ok.ok) { results.push({ item: key, ok: false, code: "not-applicable", line: ok.line }); continue; }
    const question = facts.question?.state === "open" ? facts.question : null;
    const head = facts.kind === "pr" ? facts.github.head : null;
    // The head the person saw is the one a start accepts; without the surface's, the head when the request arrived.
    const seen = facts.kind === "pr" ? req.head ?? head : null;
    const applied = applyCommands(row, reading.commands, by, {
      question, head, seenHead: seen, live: facts.live, author: facts.github.author, linked, tracked: [...(await s.tracked(db))],
      ...(req.replyTo ? { replyRef: req.replyTo } : {}),
    });
    const base = { item: key, at: now, key: said, ...(seen ? { head: seen } : {}), by, text: req.text, commands: reading.commands };
    await s.reduce(db, question && answersQuestion(reading.commands) ? { ...base, kind: "answer", questionId: question.id } : { ...base, kind: "command" });
    const v = await s.view(db, key);
    results.push(v ? { item: key, ok: true, commands: reading.commands, line: applied.line + note, view: v } : { item: key, ok: false, code: "not-found", line: t("AutoCraft has no record of {ref}.", { ref: refOf(key) }) });
  }
  if (!results.some((x) => x.ok)) return refused((results[0] as Extract<ItemResult, { ok: false }>).code, results.map((x) => x.line).join(" "));
  return { kind: "applied", said, reading, items: results };
}
