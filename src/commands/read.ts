// A model reading of text the command parser could not read, on every surface. The caller lists the commands the items can take now
// (read-choice.ts, over a ReadContext it loads) and Jev picks one with a single choice question, server side, with no Task Runner;
// choices that would run the same command count as one. A reading runs as if the sender had typed it only with Jev's probability at
// READ_RUN_SCORE or more, a lead of READ_MARGIN or more over the next choice, the message's own items (a text that names another item
// is only proposed), and no condition or hedge in the text (a hold runs anyway) (readingRuns). "None of these" is no reading. A
// reading of `ask` (the text is only a question) runs at the same bar; on a surface without questions `ask` is no choice.
// When Jev's choice does not run (Jev unsure, or no answer), Haiku translates the text into one command in the parser's words: on the
// sender's own Task Runner first (a bound call, outside its slots), else on any Task Runner's Interactive slots (never for a quiet
// item), never on pipeline slots. The command must parse in full, name no item the text does not, and hold no word in a fix's
// instructions that the text (or a plan part's title) does not; Jev's score of whether the text asks for exactly it decides as above.
// When Haiku's reading does not run either, the caller proposes Jev's choice, and the next one too at READ_SECOND_SCORE or more
// (Haiku's reading when Jev gave no answer); when no Task Runner was free for Haiku, the caller's reply gives that reason. The
// text goes only into the calls, whose recorded texts are deleted when they end.
// run-text.ts runs readings for the workflow core; src/commands/request.ts for the item core.
import { runModelStep, type ClaudeStep, type JevStep } from "../agents/step.ts";
import { removeRunTexts } from "../data/inference/index.ts";
import type { Db } from "../db/index.ts";
import { homeOwner, knownOwner } from "../owners.ts";
import { CLAUDE_PROMPTS, jevRequestOf } from "../prompts/index.ts";
import { tierOfModel } from "../remote/mode.ts";
import { interactiveTaker, ownTaker } from "../remote/takers.ts";
import { askedQuestion, CONDITION, GUARD, MEANING_WORDS, parse, type ParseOptions } from "./parse.ts";
import type { ItemRef, Parsed } from "./parsed.ts";
import { addedWords, jevScore, NONE_CHOICE, parseTranslation, READ_MARGIN, READ_RUN_SCORE, READ_SECOND_SCORE, readState, scoreState, type ReadAsk, type ScoreAsk } from "./read-ask.ts";
import { ASK_CHOICE, candidatesFor, choiceCriteria, groupChoice, jevChoice, type Candidate, type ChoiceItem, type Distribution } from "./read-choice.ts";

export { READ_MARGIN, READ_RUN_SCORE, READ_SECOND_SCORE } from "./read-ask.ts";
/** The longest a reading may take, from the first call to the score, while the sender waits for the reply (dashboard, agent, Discord); past it the parser's own reply goes out. */
export const READ_WAIT_MS = 45_000;
/** The same for a reading off the request (a GitHub comment, read off the comment drain). */
export const READ_BACKGROUND_WAIT_MS = 90_000;
/** Items one message may be about. */
export const READ_OWN_MAX = 100;
/** How long each translate call waits in the queue for a Task Runner to take it. */
export const READ_TAKE_WAIT_MS = 8_000;
/** The step the calls are recorded under; their texts are deleted when they end. */
export const READ_STEP = "command-read";
/** Words that put a command off to a later time or carve something out of it, beside the parser's own condition words (CONDITION). */
const LATER = /(?<![\w-])(?:if|after|when|until|once|before|later|tomorrow|except|without|minus|other than|apart from|instead of)(?![\w-])/i;
/**
 * A text that negates, hedges, asks or sets a condition: the parser's guard (GUARD), the words an unclear reply never reads back as a
 * command (MEANING_WORDS), its condition words (CONDITION) and LATER. Such a text never runs a reading, unless it is a hold.
 */
export function hedged(text: string): boolean {
  const s = text.replace(/[\u2018\u2019]/g, "'");
  return GUARD.test(s) || MEANING_WORDS.test(s) || LATER.test(s) || s.toLowerCase().split(/[^\p{L}']+/u).some((w) => CONDITION.test(w));
}

export type Translation = { command: string | null; confidence: number };
/**
 * `fit`: how its items fit the message (itemsFit). `asks`: the command is ask, the text only a question. `lead`: how far Jev's choice is
 * ahead of the next most probable one (absent for a translation). `also`: the next most probable command, proposed beside it.
 */
export type Reading = { command: string; parsed: Parsed; score: number; source: "jev" | "haiku"; fit: "own" | "text"; asks?: true; lead?: number; also?: string };

/** A translation that reads the text as a question: `ask` alone, or with words after it other than the author's. */
const readsAsk = (command: string): boolean => /^ask$/i.test(command.trim()) || askedQuestion(command) !== null;

/** The choice question's input: the message and its items as the call shows them, and the choices. */
export type ChooseAsk = { ask: ReadAsk; candidates: Candidate[] };

/** What tests replace: Jev's choice, the translate call and Jev's score (each null: no answer). */
export type ReadDeps = {
  choose?: (db: Db, ask: ChooseAsk) => Promise<Distribution | null>;
  /** `ownOnly`: only the sender's own Task Runner may read it (a quiet item). `no-runner`: no Task Runner could take the call. */
  translate?: (db: Db, ask: ReadAsk, login: string, o: { ownOnly: boolean; takeWaitMs?: number }) => Promise<Translation | "no-runner" | null>;
  score?: (db: Db, ask: ScoreAsk) => Promise<number | null>;
};

export type ReadText = {
  /** What the person wrote, as the model reads it. */
  text: string;
  /** The items the message was written on, or names. */
  own: readonly ItemRef[];
  /**
   * The command must name its items, exactly the items of `own` (a surface with no item of its own: Discord, a dashboard list typed
   * as text). Otherwise `own` is the item the text was written on, or the items selected: the command names none, or only those.
   */
  named: boolean;
  /** The parser found a condition beside the text's command (parseComment): a reading is only proposed. */
  condition?: boolean;
  /** The longest the reading may take (default READ_WAIT_MS). */
  waitMs?: number;
  /** How long each translate call waits for a Task Runner to take it (default READ_TAKE_WAIT_MS): longer for a reading nobody waits on. */
  takeWaitMs?: number;
  /** How the command read is parsed (the item's repo for a bare #n). */
  parse?: ParseOptions;
  deps?: ReadDeps;
};

const lower = (s: string): string => s.toLowerCase();
const nameOf = (repo: string): string => lower(repo.split("/").pop()!);

export const sameRef = (a: ItemRef, b: ItemRef): boolean => a.number === b.number && nameOf(a.repo) === nameOf(b.repo);

/**
 * Items a text names, each once: `owner/name#n`, `name#n`, a GitHub URL, and with `repo` a bare `#n`. A written owner stays in `repo`, so
 * the caller's tracked-repo check refuses another owner's repo of the same name.
 */
export function refsIn(text: string, repo?: string): ItemRef[] {
  const out: ItemRef[] = [];
  const full = (r: ItemRef): string => (r.repo.includes("/") ? lower(r.repo) : `${lower(knownOwner(r.repo) ?? homeOwner() ?? "")}/${lower(r.repo)}`);
  const add = (r: ItemRef): void => { if (!out.some((o) => o.number === r.number && full(o) === full(r))) out.push(r); };
  for (const m of text.matchAll(/github\.com\/([\w.-]+)\/([\w.-]+)\/(?:issues|pull)\/(\d+)/gi)) add({ repo: `${m[1]!}/${m[2]!}`, number: Number(m[3]) });
  for (const m of text.matchAll(/(?<![\w./#-])((?:[\w.-]+\/)?[\w.-]+)#(\d+)(?!\d)/g)) add({ repo: m[1]!, number: Number(m[2]) });
  if (repo) for (const m of text.matchAll(/(?<![\w./#-])#(\d+)(?!\d)/g)) add({ repo, number: Number(m[1]) });
  return out;
}

/**
 * How the command's items fit the message: `own` when they are the message's own (none, or exactly the items of `own`; a named list
 * must name them), `text` when every item the command names stands in the text but they are not that, a part of `own` included (it
 * may only be proposed), `none` when it names an item the text does not. A duplicate's original and an autorepin target count as named.
 */
function itemsFit(p: Parsed, command: string, read: ReadText): "own" | "text" | "none" {
  if (p.kind === "ambiguous") return "none";
  const items = p.items ?? [];
  const inText = [...read.own, ...refsIn(read.text, read.parse?.repo)];
  const home = read.parse?.repo ?? read.own[0]?.repo ?? "";
  const originals = p.kind === "commands" ? p.parts.flatMap((x) => (x.word === "close" && x.reason?.as === "duplicate" ? [{ repo: x.reason.of.repo ?? home, number: x.reason.of.number }] : [])) : [];
  // A bare #n in the command's words is a plan part or an item the parse already resolved; named items are checked by name.
  if (![...items, ...originals, ...refsIn(command)].every((i) => inText.some((o) => sameRef(i, o)))) return "none";
  const ofOwn = items.every((i) => read.own.some((o) => sameRef(i, o)));
  const all = ofOwn && read.own.every((o) => items.some((i) => sameRef(i, o)));
  const fits = read.named ? items.length > 0 && all : items.length === 0 || all;
  return fits ? "own" : "text";
}

const TRANSLATE = (id: "command.read" | "interactive.command-read"): ClaudeStep<ReadAsk, Translation> => ({
  provider: "claude", id,
  toPrompt: (a) => [a],
  parse: async (text) => {
    const v = parseTranslation(text);
    return v === null ? null : { value: v };
  },
});
/** The request of command.read.jev with only the named question (the choice question with these criteria). */
function readRequest(field: "command" | "exact" | "question", state: string, criteria?: Record<string, string>): string {
  const req = jevRequestOf("command.read.jev");
  const q = req.questions[field]!;
  return JSON.stringify({ ...req, state, questions: { [field]: criteria ? { ...q, criteria } : q } });
}
const CHOOSE: JevStep<ChooseAsk, Distribution> = {
  provider: "jev", id: "command.read.jev",
  request: (a) => ({ item: { ref: "command" }, body: readRequest("command", readState(a.ask), choiceCriteria(a.candidates)) }),
  parse: (answers, a, ctx) => {
    const c = ctx.code === 0 ? jevChoice(answers, a.candidates) : null;
    return c === null ? null : { value: c };
  },
};
const SCORE: JevStep<ScoreAsk, number> = {
  provider: "jev", id: "command.read.jev",
  request: (a) => ({ item: { ref: "command" }, body: readRequest(readsAsk(a.command) ? "question" : "exact", scoreState(a)) }),
  parse: (answers, _a, ctx) => {
    const p = ctx.code === 0 ? jevScore(answers, readsAsk(_a.command) ? "question" : "exact") : null;
    return p === null ? null : { value: p };
  },
};

/** One translate call; null when no Task Runner took it in time or it gave no answer. */
async function translateOn(db: Db, id: "command.read" | "interactive.command-read", a: ReadAsk, waitMs: number, forLogin?: string): Promise<Translation | null> {
  try {
    const r = await runModelStep(db, TRANSLATE(id), a, { maxWaitMs: waitMs, ...(forLogin ? { forLogin } : {}) });
    return r.ok ? r.value : null;
  } catch {
    return null;
  }
}

/** The repos of the call's items, by name. */
const reposOf = (a: ReadAsk): string[] => [...new Set([a.ref, ...a.items.map((i) => i.ref)].flatMap((r) => (r ? [r.split("#")[0]!.split("/").pop()!] : [])))];

/**
 * The sender's own Task Runner first; when it gives no answer, any Task Runner with a free Interactive slot, except for a quiet item
 * (`ownOnly`). A call no Task Runner can take is not made, so the sender does not wait out its queue time for nothing: `no-runner`
 * when no call was made.
 */
async function translate(db: Db, a: ReadAsk, login: string, o: { ownOnly: boolean; takeWaitMs?: number }): Promise<Translation | "no-runner" | null> {
  const wait = o.takeWaitMs ?? READ_TAKE_WAIT_MS;
  const repos = reposOf(a);
  const tier = (id: "command.read" | "interactive.command-read") => tierOfModel(CLAUDE_PROMPTS[id].models[0]!);
  try {
    const ownTakes = await ownTaker(db, login, { prompt_id: "command.read", repos, tier: tier("command.read") });
    const own = ownTakes ? await translateOn(db, "command.read", a, wait, login) : null;
    if (own || o.ownOnly) return own ?? (ownTakes ? null : "no-runner");
    if (!await interactiveTaker(db, { prompt_id: "interactive.command-read", repos, tier: tier("interactive.command-read") })) return ownTakes ? null : "no-runner";
    return await translateOn(db, "interactive.command-read", a, wait);
  } finally {
    await removeRunTexts(db, { steps: [READ_STEP], finishedOnly: true }).catch(() => 0);
  }
}

async function choose(db: Db, a: ChooseAsk): Promise<Distribution | null> {
  try {
    const r = await runModelStep(db, CHOOSE, a);
    return r.ok ? r.value : null;
  } catch {
    return null;
  } finally {
    await removeRunTexts(db, { steps: [READ_STEP], finishedOnly: true }).catch(() => 0);
  }
}

async function score(db: Db, a: ScoreAsk): Promise<number | null> {
  try {
    const r = await runModelStep(db, SCORE, a);
    return r.ok ? r.value : null;
  } catch {
    return null;
  } finally {
    await removeRunTexts(db, { steps: [READ_STEP], finishedOnly: true }).catch(() => 0);
  }
}

/** The text's question as `ask` proposes it: whole when it is short, else the usage. */
export const askProposal = (text: string): string => {
  const said = text.trim().replace(/\s+/g, " ");
  return said.length <= PROPOSED_QUESTION_CHARS ? `ask ${said}` : "ask <question>";
};

/**
 * Jev's choice among the commands the items can take now: undefined when Jev gave no answer, null when it chose none of them. A text
 * that names an item that is not one of the message's own only proposes it.
 */
async function chosen(db: Db, read: ReadText, ctx: ReadContext): Promise<Reading | null | undefined> {
  const { ask } = ctx;
  const candidates = candidatesFor(ctx.choice, read.text, { asks: ctx.asks });
  const dist = await (read.deps?.choose ?? choose)(db, { ask, candidates });
  const c = dist ? groupChoice(dist, candidates, ctx.effects?.(candidates)) : null;
  if (!c) return undefined;
  const pick = candidates.find((x) => x.label === c.label)!;
  if (pick.label === NONE_CHOICE) return null;
  const next = c.second ? candidates.find((x) => x.label === c.second!.label) : undefined;
  const also = next && c.second!.score >= READ_SECOND_SCORE ? (next.label === ASK_CHOICE ? askProposal(read.text) : next.parsed ? next.command : undefined) : undefined;
  const lead = c.score - (c.second?.score ?? 0);
  const base = { score: c.score, source: "jev" as const, lead, ...(also ? { also } : {}) };
  if (pick.label === ASK_CHOICE) return { ...base, command: "ask", parsed: { kind: "ambiguous", understood: "", rest: "" }, fit: read.own.length === 1 ? "own" : "text", asks: true };
  const others = refsIn(read.text, read.parse?.repo).some((r) => !read.own.some((o) => sameRef(r, o)));
  const parsed: Parsed = read.named ? { ...pick.parsed!, items: [...read.own] } as Parsed : pick.parsed!;
  return { ...base, command: pick.command, parsed, fit: others ? "text" : "own" };
}

/**
 * What the readers see of the message's items, from whichever core holds their state: the call's input, whether one item is quiet,
 * the items as the choices see them, what each choice would run (choices with the same key are one effect), and whether `ask` is a choice.
 */
export type ReadContext = { ask: ReadAsk; quiet: boolean; choice: ChoiceItem[]; effects?: (cands: readonly Candidate[]) => ReadonlyMap<string, string>; /** The surface answers questions: `ask` is a choice. */ asks: boolean };

/**
 * readCommand over a context the caller loaded. `noRunner`: Jev's choice did not run and no Task Runner was free for Haiku, so
 * the reading is Jev's unsure one, or none.
 */
export async function readCommandWith(db: Db, login: string, read: ReadText, ctx: ReadContext): Promise<{ reading: Reading | null; noRunner: boolean }> {
  const picked = await chosen(db, read, ctx);
  if (picked === null || (picked && readingRuns(picked, read))) return { reading: picked, noRunner: false };
  const haiku = await translated(db, login, read, ctx.ask, ctx.quiet);
  if (haiku === "no-runner") return { reading: picked ?? null, noRunner: true };
  return { reading: picked && !(haiku && readingRuns(haiku, read)) ? picked : haiku, noRunner: false };
}

/** Haiku's translation of the text, checked by the parser and scored by Jev; null when there is none, `no-runner` when no Task Runner could take it. */
async function translated(db: Db, login: string, read: ReadText, ask: ReadAsk, quiet: boolean): Promise<Reading | "no-runner" | null> {
  const tr = await (read.deps?.translate ?? translate)(db, ask, login, { ownOnly: quiet, ...(read.takeWaitMs !== undefined && { takeWaitMs: read.takeWaitMs }) });
  if (tr === "no-runner") return tr;
  if (!tr?.command) return null;
  if (readsAsk(tr.command)) {
    const p = await (read.deps?.score ?? score)(db, { message: ask.message, command: "ask" });
    const fit = read.own.length === 1 ? "own" : "text";
    const parsed: Parsed = { kind: "ambiguous", understood: "", rest: "" };
    return p === null ? { command: "ask", parsed, score: tr.confidence, source: "haiku", fit, asks: true } : { command: "ask", parsed, score: p, source: "jev", fit, asks: true };
  }
  const parsed = parse(tr.command, read.parse);
  const fit = itemsFit(parsed, tr.command, read);
  if (fit === "none") return null;
  // A fix's words are the person's own: a reading that adds to them is no reading.
  if (parsed.kind === "commands" && parsed.parts.some((x) => x.word === "fix" && typeof x.part === "string" && addedWords(x.text ?? x.part, ask).length)) return null;
  const p = await (read.deps?.score ?? score)(db, { message: ask.message, command: tr.command });
  return p === null ? { command: tr.command, parsed, score: tr.confidence, source: "haiku", fit } : { command: tr.command, parsed, score: p, source: "jev", fit };
}

/** The longest question a proposal quotes whole; a longer one is proposed as the usage. */
const PROPOSED_QUESTION_CHARS = 200;

/** Resolves after `ms` with null, or with the promise's value; a rejection is null. */
export const within = <T>(ms: number, p: Promise<T>): Promise<T | null> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p.catch(() => null), new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); })]).finally(() => clearTimeout(timer));
};

const isHold = (p: Parsed): boolean => p.kind === "commands" && p.parts.length > 0 && p.parts.every((x) => x.word === "hold");

/**
 * Whether a reading runs without asking: Jev's score at READ_RUN_SCORE or more with Jev's choice READ_MARGIN or more ahead of the next
 * (Haiku's own confidence only proposes), items that are
 * the message's own, and no condition the parser found and no hedge in the text, unless it is a hold.
 */
export const readingRuns = (r: Reading, read: Pick<ReadText, "text" | "condition">): boolean =>
  r.source === "jev" && r.score >= READ_RUN_SCORE && (r.lead === undefined || r.lead >= READ_MARGIN) && r.fit === "own" && (isHold(r.parsed) || !!r.asks || (!read.condition && !hedged(read.text)));
