// A formal "changes requested" review by someone with write access holds the PR: no fix-up, CI fix or merge while it stands
// (src/item/next.ts), and every landing reads it live first (src/merge/train/land.ts). Conflict merges go on. GitHub's rule: a
// reviewer's CHANGES_REQUESTED stands, across pushes, until that reviewer approves or the review is dismissed. Comments and
// COMMENTED reviews neither block nor clear it, and neither does GitHub's `reviewDecision` alone: with no writer's review that
// names who asked, nobody could clear it from AutoCraft. A reviewer's own later instruction on the item that starts or approves
// work (instructionsOf) overrules their review; another writer's still holds.
//
// One source, one decision. GitHub's `latestOpinionatedReviews(writersOnly: true)` is each writer's current opinion, decided on
// write access (an association is relative to the viewer). The mirror's sync stores it per PR and the landing's live read stores
// it again (review_gates; the fresher read wins); `heldBy` decides on it for the planner and for the landing alike.
import type { Querier } from "../mirror.ts";
import { ownerOf } from "../owners.ts";
import { markGateFailures, saveGates } from "../data/mirror/index.ts";
import type { Db } from "../db/index.ts";
import { AUTO_RULE, type ItemRow } from "../item/contract.ts";
import type { Command } from "../commands/contract.ts";
import { FORMAL_REVIEWS, gateRow, writerReviews, type FormalNode, type WriterReview } from "./writer-reviews.ts";

export { FORMAL_REVIEWS, formalReviews, REVIEW_READ_FAILURES, writerReviews, type WriterReview } from "./writer-reviews.ts";

/** Each person's latest instruction on the item that starts or approves work, by lower-case login. */
export type Instructions = ReadonlyMap<string, string>;

const lower = (s: string): string => s.toLowerCase();
const ms = (iso: string | null | undefined): number => (iso ? Date.parse(iso) : NaN);

/** The command words that start or approve work; `do` only as a change (`ask` is a question). */
function startsWork(c: Command): boolean {
  switch (c.word) {
    case "yes": case "review": case "merge": case "implement": case "plan": case "fix": case "answer": return true;
    case "do": return c.form === "push";
    default: return false;
  }
}

/** A command or answer event (item_events data) as an instruction that starts or approves work, or not. */
export function instructs(kind: string, data: Record<string, unknown> | null): boolean {
  if (!data) return false;
  if (kind === "answer" && data.yes === true) return true;
  const commands = Array.isArray(data.commands) ? (data.commands as Command[]) : [];
  return (kind === "command" || kind === "answer") && commands.some((c) => !!c && typeof c === "object" && startsWork(c));
}

/** A person's latest instructions on the item: those events (`events`, by lower-case login), and the approval and start the row keeps. */
export function instructionsOf(events: Instructions | undefined, row: Pick<ItemRow, "approved" | "started">): Map<string, string> {
  const out = new Map(events ?? []);
  for (const by of [row.approved, row.started]) {
    if (!by || by.login === AUTO_RULE) continue;
    const was = out.get(lower(by.login));
    if (was === undefined || ms(by.at) > ms(was)) out.set(lower(by.login), by.at);
  }
  return out;
}

/**
 * The writers whose changes-requested review holds the PR, sorted; empty when none does. A reviewer whose own instruction came
 * after their review is left out. The planner and the landing both decide with this.
 */
export function heldBy(reviews: readonly WriterReview[], instructed: Instructions): string[] {
  const out = new Set<string>();
  for (const r of reviews) {
    if (r.state !== "CHANGES_REQUESTED") continue;
    const i = instructed.get(lower(r.login));
    if (i !== undefined && ms(i) > ms(r.at)) continue;
    out.add(r.login);
  }
  return [...out].sort();
}

/** Why the review of `by` holds the PR. */
export const heldReason = (by: readonly string[]): string => `changes requested by a maintainer (${by.join(", ")})`;


const SMALL_QUERY = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { ${FORMAL_REVIEWS} } } }`;

/** A small live read of one PR's writer reviews; undefined when it fails. */
async function readReviews(q: Querier, repo: string, number: number, log: (line: string) => void): Promise<WriterReview[] | undefined> {
  try {
    const res = await q.query(SMALL_QUERY, { owner: ownerOf(repo), name: repo, number });
    const pr = res?.repository?.pullRequest;
    if (!pr) throw new Error("no such PR");
    return writerReviews((pr.latestOpinionatedReviews?.nodes ?? []) as FormalNode[]);
  } catch (e) {
    log(`  ${repo}#${number}: could not read its reviews (${String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 200)})`);
    return undefined;
  }
}

/**
 * A live read of the PR's writer reviews, stored for the planner: a success resets the failure count and returns the reviews, a
 * failure adds one and returns the failed reads in a row so far.
 */
export async function readGate(db: Db, q: Querier, repo: string, number: number, log: (line: string) => void, at: string): Promise<{ reviews: WriterReview[] } | { failures: number }> {
  const reviews = await readReviews(q, repo, number, log);
  if (!reviews) return { failures: await markGateFailures(db, repo, number, at) };
  await saveGates(db, [gateRow(repo, number, reviews, at)]);
  return { reviews };
}

/**
 * Just before a merge lands: a live read of the PR's writer reviews (readGate). `blocked`: why a writer's review holds the PR
 * (heldBy with `instructed`); the caller must not land it. `failures`: on a failed read, the failed reads in a row so far; the
 * caller skips the PR instead of merging blind.
 */
export async function liveGateChecked(db: Db, q: Querier, repo: string, number: number, log: (line: string) => void, o: { instructed?: Instructions; at?: string } = {}): Promise<{ blocked: string | null } | { failures: number }> {
  const r = await readGate(db, q, repo, number, log, o.at ?? new Date().toISOString());
  if ("failures" in r) return r;
  const by = heldBy(r.reviews, o.instructed ?? new Map());
  return { blocked: by.length ? heldReason(by) : null };
}
