// Commands to intent (design 7.1): a command sets intent on the item row, queues a task, or both. An answer is the same
// commands, applied against the open question: a yes runs its recommendation (design 6.3). Pure; the reducer writes the result.
import { t } from "../i18n/index.ts";
import { parsePrRef, repinTarget, trackedDep } from "../task/kinds/repin-manifest.ts";
import { AUTO_RULE, itemId, WEIGHT_MAX, WEIGHT_MIN, type By, type Goal, type ItemKey, type ItemRow, type LiveTasks, type Part, type Question } from "../item/contract.ts";
import type { Effect } from "../effects/contract.ts";
import { pushesOf, type TaskSpec } from "../task/contract.ts";
import type { Command } from "./contract.ts";
import { partsMatching } from "./parts.ts";

export type Applied = {
  /** The row with the intent set; a pushing request behind a live pushing task is appended to `row.requests`. */
  row: ItemRow;
  /** Tasks to insert now (do, ask, autorepin): read-only ones always; a pushing one only when no pushing task stays live. */
  tasks: TaskSpec[];
  effects: Effect[];
  /** `all`: every live task and request (hold, backlog, close). Else the queued tasks next() started that a person's pushing task replaces. */
  cancel: "all" | number[];
  /**
   * A person's pushing task that waits behind the live pushing task (running, or queued by a person): that task's id. The
   * confirmation line says it runs after it.
   */
  queuedBehind: number | null;
  /** The one-line confirmation, the same on every surface. */
  line: string;
};

export type ApplyContext = {
  question: Question | null;
  head: string | null;
  /**
   * The pull request's head the person saw when they wrote the command (the comment's head, the dashboard's view). A start
   * accepts this head, so commits after it get a delta review (next() 8). Absent: the head in the facts.
   */
  seenHead?: string | null;
  live: LiveTasks;
  /** The item's author (facts.github.author): who `ask author` posts to. Without it no ask-author effect is made. */
  author?: string | null;
  /** Where a reply to the request goes on its surface (Request.replyTo of a Discord, agent or dashboard request): kept in the task's trigger. */
  replyRef?: string;
  /** The links the item waits on (LinkFacts.waitsOn), with the head a pin was read at: what an `ignore` names. */
  linked?: readonly Linked[];
  /** The tracked repos: an autorepin's target is read against them (TaskTrigger.upstream). Without them it names no upstream. */
  tracked?: readonly string[];
};

/** The head the person saw (`head` of a request, a command or an answer event); null when the surface did not give one. */
export function seenHeadOf(x: object): string | null {
  const head = (x as { head?: unknown }).head;
  return typeof head === "string" && head ? head : null;
}

/** Commands that leave an open question open: they change the priority, park the item, take it over, or only ask about it. */
const ASIDE: ReadonlySet<Command["word"]> = new Set(["weight", "hold", "backlog", "take"]);

/** Whether the commands answer the item's open question; otherwise they apply beside it and it stays open. */
export function answersQuestion(commands: readonly Command[]): boolean {
  return commands.some((c) => !ASIDE.has(c.word) && !(c.word === "do" && c.form === "read-only"));
}

/** The work a recommendation runs before its merge: what a bare `merge` on it runs too (owner, 11-28). */
const WORK: ReadonlySet<Command["word"]> = new Set(["fix", "drop", "do", "implement", "autorepin"]);

/**
 * The commands an answer runs: a yes is the recommendation's commands; a bare `merge` on a recommendation runs its work, then
 * merges. Without a question a yes runs nothing (a yes on a parked item resumes it, in applyCommands).
 */
export function expandAnswer(commands: readonly Command[], q: Question | null): Command[] {
  if (!q) return commands.filter((c) => c.word !== "yes");
  const out = commands.flatMap((c) => (c.word === "yes" ? q.recommendation : [c]));
  const deciding = commands.filter((c) => c.word !== "weight");
  if (q.kind === "recommendation" && deciding.length === 1 && deciding[0]!.word === "merge") return [...q.recommendation.filter((c) => WORK.has(c.word)), ...out];
  return out;
}

const refText = (row: ItemRow): string => `${row.item.repo}#${row.item.number}`;

/** A link the item waits on: the other item, and the head a pin was read at (null: a text link). */
export type Linked = { item: ItemKey; head: string | null };

/** The links among `linked` to the pull request a target as written names. */
function linkedNamed(linked: readonly Linked[], target: string): Linked[] {
  const ref = parsePrRef(target);
  return ref ? linked.filter((l) => l.item.repo.toLowerCase() === ref.name.toLowerCase() && l.item.number === ref.number) : [];
}

/** An autorepin target's upstream in a tracked repo and its `via` branch, for the task's trigger; none for `off` or another repo. */
function repinOf(target: string | null, tracked: readonly string[] | undefined): { upstream?: ItemKey; via?: string } {
  const r = repinTarget(target);
  const upstream = r && r !== "off" && tracked ? trackedDep(tracked, r.ref) : null;
  return upstream ? { upstream, ...(r && r !== "off" && r.via ? { via: r.via } : {}) } : {};
}
const listOf = (ns: readonly number[]): string => (ns.length === 1 ? String(ns[0]) : `${ns.slice(0, -1).join(", ")} and ${ns.at(-1)}`);
const isOpen = (p: Part): boolean => p.state === "planned" || p.state === "listed";

/** The parts a part reference names: its number, or words of its title among the open parts. */
function partNamed(row: ItemRow, part: number | string): Part[] {
  if (typeof part === "number") return row.parts.filter((p) => p.n === part);
  return partsMatching(row.parts, part, ["planned", "listed"]);
}

/**
 * Whether the commands may be applied to this item at all (a merge on an issue, implement on a PR, ignore on a pull request the
 * item does not wait on). `linked`: the items the item waits on (LinkFacts.waitsOn). Pure.
 */
export function applicable(row: ItemRow, commands: Command[], linked: readonly Linked[] = []): { ok: true } | { ok: false; line: string } {
  const no = (line: string): { ok: false; line: string } => ({ ok: false, line });
  const ref = refText(row);
  if (row.state === "merged" || row.state === "closed") {
    if (commands.every((c) => c.word === "do" && c.form === "read-only")) return { ok: true };
    return no(row.state === "merged" ? t("{ref} is merged.", { ref }) : t("{ref} is closed.", { ref }));
  }
  const words = commands.filter((c) => c.word !== "weight");
  for (const c of commands) {
    switch (c.word) {
      case "implement":
        if (row.kind === "pr") return no(t("{ref} is a pull request; implement is for issues. Send merge or review.", { ref }));
        break;
      case "merge":
        if (row.kind === "issue" && row.goal === null) return no(t("{ref} is an issue: it merges through its pull request. Send implement and merge.", { ref }));
        break;
      case "autorepin":
        if (row.kind === "issue") return no(t("{ref} is an issue; autorepin is for pull requests.", { ref }));
        break;
      case "ignore": {
        if (row.kind === "issue") return no(t("{ref} is an issue; ignore is for pull requests.", { ref }));
        if (!linkedNamed(linked, c.target).length) {
          return no(t("{ref} does not wait on {target}: ignore names a pull request of a tracked repository that it waits on.", { ref, target: c.target }));
        }
        break;
      }
      case "fix":
        for (const n of c.parts ?? []) if (!row.parts.some((p) => p.n === n)) return no(t("{ref} has no part {n}.", { ref, n }));
        break;
      case "drop": {
        const found = partNamed(row, c.part);
        if (!found.length) return no(typeof c.part === "number" ? t("{ref} has no part {n}.", { ref, n: c.part }) : t("No open part of {ref} matches “{words}”.", { ref, words: c.part }));
        if (found.length > 1) return no(t("“{words}” names parts {parts} of {ref}: drop them by number.", { ref, words: String(c.part), parts: listOf(found.map((p) => p.n)) }));
        if (found[0]!.state === "fixed") return no(t("Part {n} of {ref} is fixed already.", { ref, n: found[0]!.n }));
        break;
      }
      case "resume":
        if (!row.parked && words.length === 1) return no(t("{ref} is not on hold.", { ref }));
        break;
      case "take":
        if (row.started?.login !== AUTO_RULE) return no(t("Only work the automatic merge rule started can be taken: {ref} was started by {login}.", { ref, login: row.started?.login ?? t("nobody") }));
        break;
      case "release":
        if (row.goal === null && !row.parked) return no(t("Nothing is started on {ref}.", { ref }));
        break;
      default:
        break;
    }
  }
  return { ok: true };
}

/**
 * Applies one person's commands to the row; an answer's commands run against the open question. A pushing task (`do` push
 * form, `autorepin`) meets `live.pushing` by the rule of TaskSpec.pushes. Pure.
 */
export function applyCommands(row: ItemRow, commands: Command[], by: By, o: ApplyContext): Applied {
  const r: ItemRow = { ...row, parts: row.parts.map((p) => ({ ...p })), requests: [...row.requests] };
  const tasks: TaskSpec[] = [];
  const effects: Effect[] = [];
  const replaced: number[] = [];
  let all = false;
  let queuedBehind: number | null = null;
  const lines: string[] = [];
  const who = { login: by.login };

  const list = expandAnswer(commands, o.question);
  // The head a person's start, answer or `do` was written at; check 14 approves fork runs only there.
  const seen = by.login !== AUTO_RULE && r.kind === "pr" ? o.seenHead ?? o.head : null;
  if (seen && ((o.question && answersQuestion(commands)) || list.some((c) => c.word === "do"))) r.seenHead = seen;
  if (o.question && answersQuestion(commands)) lines.push(t("Answered by {login}.", who));
  if (!o.question && row.parked && commands.some((c) => c.word === "yes")) list.unshift({ word: "resume" });

  // A fix-up with nothing listed yet needs a review to find what to fix: a full review before the merge, or a review on its own.
  const fixUpBlind = list.some((c) => c.word === "fix" && c.parts === null) && !r.parts.some(isOpen);
  // A yes to "the approver lost write access" approves in the answerer's name: keeping the old approver would ask it again.
  const reapproves = o.question !== null && answersQuestion(commands) && o.question.cause.kind === "cannot" && o.question.cause.rule === "approver-access";
  const keepApproval = (): By => (r.approved && r.approved.login !== AUTO_RULE && !reapproves ? r.approved : by);
  const start = (goal: Goal): void => {
    if (r.goal === null || r.started === null || r.started.login === AUTO_RULE) r.started = by;
    r.goal = goal;
    r.parked = null;
    const accepted = o.seenHead ?? o.head;
    if (accepted) r.acceptedHead = accepted;
    if (seen) r.seenHead = seen;
  };
  let pushingPlaced = false;
  const placePushing = (spec: TaskSpec, what: string): void => {
    const live = o.live.pushing;
    if (!pushingPlaced && !all && !r.requests.length && (!live || (!live.claimed && live.task.requestedBy === null))) {
      if (live) replaced.push(live.task.id);
      tasks.push(spec);
      lines.push(t("Queued: {what}.", { what }));
    } else {
      r.requests.push(spec);
      queuedBehind = live?.task.id ?? null;
      lines.push(queuedBehind === null ? t("Queued after the work already asked for: {what}.", { what }) : t("Queued after task {id}: {what}.", { what, id: queuedBehind }));
    }
    pushingPlaced = true;
  };
  const doSpec = (instruction: string | null, form: "push" | "read-only", preset?: "autorepin"): TaskSpec => ({
    item: row.item, kind: "do", scope: form, pushes: pushesOf("do", form), instruction,
    trigger: { ...(preset ? { preset, ...repinOf(instruction, o.tracked) } : {}), replyTo: { via: by.via, ...(o.replyRef ? { ref: o.replyRef } : {}) } }, requestedBy: by, headAtStart: o.head,
  });
  const clearWork = (): void => {
    all = true;
    r.requests = [];
  };

  for (const c of list) {
    switch (c.word) {
      case "yes":
        break;
      case "review":
        start("review");
        r.approved = null;
        r.fullReview = false;
        lines.push(t("Review started by {login}; it comes back with one recommendation.", who));
        break;
      case "merge":
        if (row.kind === "issue") {
          start("implement");
          r.approved = keepApproval();
          lines.push(t("Approved for merge by {login}: the implementation merges when its review finds no blocker.", { login: r.approved.login }));
          break;
        }
        start("merge");
        r.approved = keepApproval();
        r.fullReview = c.fullReview || fixUpBlind;
        lines.push(r.fullReview
          ? t("Approved for merge by {login} if the full review finds no blocker; AutoCraft makes its fixes and merges on green CI.", { login: r.approved.login })
          : t("Approved for merge by {login}; AutoCraft makes any outstanding fixes and merges on green CI.", { login: r.approved.login }));
        break;
      case "implement":
        start("implement");
        r.approved = c.thenMerge ? keepApproval() : null;
        if (c.instructions) {
          const n = Math.max(0, ...r.parts.map((p) => p.n)) + 1;
          r.parts.push({ n, title: c.instructions, source: "person", blocking: false, state: "planned" });
        }
        lines.push(c.thenMerge
          ? t("Implementation started by {login}; the pull request merges when its review finds no blocker.", who)
          : t("Implementation started by {login}; the pull request comes back with one recommendation.", who));
        break;
      case "fix": {
        // A bare fix-up takes over the parts planned on the review's recommendation too, and leaves code that belongs upstream
        // to its follow-up: moving it is not a change to this PR.
        const named = c.parts ?? r.parts.filter((p) => (p.state === "listed" && !p.placement) || (p.state === "planned" && p.recommended)).map((p) => p.n);
        const planned: number[] = [];
        const done: number[] = [];
        for (const p of r.parts) {
          if (!named.includes(p.n)) continue;
          if (p.state === "fixed") { done.push(p.n); continue; }
          p.state = "planned";
          // A person's fix is theirs: its failure asks them, even for a part the review's recommendation planned.
          delete p.recommended;
          delete p.droppedBy;
          delete p.droppedAt;
          planned.push(p.n);
        }
        if (r.goal === null) start("review");
        else if (c.parts === null && !planned.length && r.goal === "merge") r.fullReview = true;
        if (planned.length) lines.push(t("Planned: part {parts}.", { parts: listOf(planned) }));
        if (done.length) lines.push(t("Part {parts} is fixed already.", { parts: listOf(done) }));
        if (c.parts === null && !planned.length && !done.length) lines.push(t("Nothing is listed to fix yet: a full review finds what to fix first."));
        break;
      }
      case "drop": {
        const [p] = partNamed(r, c.part);
        if (!p || p.state === "fixed") break;
        p.state = "dropped";
        p.droppedBy = by.login;
        p.droppedAt = by.at;
        lines.push(t("Dropped: part {n}.", { n: p.n }));
        break;
      }
      case "do": {
        const spec = doSpec(c.instructions, c.form);
        if (c.form === "read-only") {
          tasks.push(spec);
          lines.push(t("Asked: {what}", { what: c.instructions }));
        } else placePushing(spec, c.instructions);
        break;
      }
      case "autorepin": {
        const target = "target" in c && typeof c.target === "string" ? c.target : null;
        placePushing(doSpec(target, "push", "autorepin"), target ? t("autorepin {target}", { target }) : t("autorepin"));
        break;
      }
      case "ask-author":
        r.authorAsk = { by, at: by.at, ...(c.words ? { text: c.words } : {}) };
        if (o.author) {
          effects.push({
            item: row.item, as: null, key: `ask-author:${itemId(row.item)}:${by.login}:${by.at}`, kind: "ask-author", author: o.author,
            body: c.words ?? t("Could you finish or fix this? AutoCraft goes on after your next push or reply."),
          });
        }
        lines.push(t("Asked the author; AutoCraft waits for their push or reply."));
        break;
      case "hold":
      case "backlog":
        if (r.parked?.kind === c.word) {
          lines.push(c.word === "hold" ? t("{ref} is on hold already.", { ref: refText(row) }) : t("{ref} is in the backlog already.", { ref: refText(row) }));
          break;
        }
        r.parked = { kind: c.word, by: by.login, at: by.at };
        clearWork();
        lines.push(c.word === "hold" ? t("On hold by {login}.", who) : t("Moved to the backlog by {login}.", who));
        break;
      case "resume":
        if (!r.parked) break;
        r.parked = null;
        lines.push(t("Resumed by {login}.", who));
        break;
      case "close": {
        const reason = c.reason?.as ?? "completed";
        effects.push({
          item: row.item, as: by.login, key: `close:${itemId(row.item)}:${by.login}:${by.at}`, kind: "close", reason,
          ...(c.reason?.as === "duplicate" ? { duplicateOf: c.reason.of } : {}),
        });
        clearWork();
        lines.push(c.reason?.as === "duplicate"
          ? t("Closing as a duplicate of {of}, as {login}.", { of: `${c.reason.of.repo}#${c.reason.of.number}`, login: by.login })
          : reason === "not-planned" ? t("Closing as not planned, as {login}.", who) : t("Closing as completed, as {login}.", who));
        break;
      }
      case "ignore": {
        // The ignore names the head the link was read at, so it holds for that link whatever the PR's head is now.
        for (const l of linkedNamed(o.linked ?? [], c.target)) {
          if (!r.ignored.some((x) => x.item.repo === l.item.repo && x.item.number === l.item.number && x.head === l.head)) r.ignored = [...r.ignored, { item: l.item, head: l.head }];
        }
        lines.push(t("Goes on without waiting for {target}.", { target: c.target }));
        break;
      }
      case "weight":
        r.weight = Math.min(WEIGHT_MAX, Math.max(WEIGHT_MIN, Math.round(c.weight)));
        lines.push(t("Weight {n}.", { n: r.weight }));
        break;
      case "take":
        if (r.started?.login !== AUTO_RULE) break;
        r.started = by;
        // The taker's work is a person's: an approval the automatic rule gave becomes theirs, so no switch pauses it.
        if (r.approved?.login === AUTO_RULE) r.approved = by;
        lines.push(t("Taken over by {login}.", who));
        break;
      case "release":
        r.goal = null;
        r.approved = null;
        r.started = null;
        r.fullReview = false;
        r.authorAsk = null;
        r.parked = null;
        clearWork();
        lines.push(t("Released by {login}; nothing is started.", who));
        break;
    }
  }
  // A hold, backlog, close or release ends every pushing request of this message too; a question asked beside it still runs.
  const kept = all ? tasks.filter((x) => !x.pushes) : tasks;
  return {
    row: r, tasks: kept, effects, cancel: all ? "all" : replaced, queuedBehind: all ? null : queuedBehind,
    line: lines.join(" ") || t("Nothing changed on {ref}.", { ref: refText(row) }),
  };
}
