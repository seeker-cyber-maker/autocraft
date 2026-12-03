// The one retry rule (design 3.5): infra failures 1–3 at a head retry after 1, 5, 15 minutes and do not count as tries; the
// fourth is wait infra (a call given back by its bound Task Runner retries at once and counts as neither); a fault of AutoCraft's own (FaultEnd) waits for new code at once and counts as neither. Work
// failures start try 2 at once in a fresh session; two at one head ask failed-twice. A diff that could not be read backs off
// on the infra series and its third failure at one head asks cannot. A session stopped at its progress limits
// goes on once per task from its workspace; the task's next stop is a work failure. T1.7.
import type { Tries } from "../item/contract.ts";
import { DIFF_UNREAD_MAX, GIVEN_BACK, INFRA_BACKOFF_MS, INFRA_FAILURES_MAX, STOPS_CONTINUED_MAX, WORK_TRIES_MAX, type FailedEnd, type FaultEnd, type InfraEnd, type RetryDecision, type StoppedEnd, type UnreadEnd } from "./contract.ts";

/**
 * The rule for a run that ended without a usable outcome: `end` is the run's end (outcome `failed`, infra, or a progress
 * stop), or `trigger-holds` for a nothing-to-do whose trigger still holds. `tries` are the counts at the head before this run;
 * `stopsWentOn`: the task's earlier progress stops that a later run went on from (StoppedEnd.wentOn). Pure.
 */
export function retryRule(tries: Tries, end: FailedEnd | InfraEnd | StoppedEnd | FaultEnd | UnreadEnd | { end: "trigger-holds" }, now: string, stopsWentOn = 0): RetryDecision {
  // AutoCraft's own fault: no layer failed and no retry series helps; the task waits for a deploy (queuedHold).
  if (end.end === "fault") return { type: "fault" };
  // A diff neither GitHub nor git gives is this item's, not a layer's: it backs off on the infra series and then asks a person.
  if (end.end === "unread") {
    const n = (tries.unread ?? 0) + 1;
    if (n >= DIFF_UNREAD_MAX) return { type: "cannot", block: { rule: "diff-unread", detail: unreadText(end.head, end.error) } };
    return { type: "backoff", until: new Date(Date.parse(now) + INFRA_BACKOFF_MS[n - 1]!).toISOString(), infraFailures: tries.infra };
  }
  // A call its bound Task Runner gave back (the runner went offline, asleep or not ready) says nothing about the task or a layer:
  // it is bound again at once to a runner that can take it, without a backoff and without counting toward wait infra.
  if (end.end === "infra" && end.layer === "runner" && end.error.startsWith(GIVEN_BACK)) return { type: "backoff", until: now, infraFailures: tries.infra };
  if (end.end === "infra") {
    const n = tries.infra + 1;
    if (n >= INFRA_FAILURES_MAX) return { type: "infra", layer: end.layer, infraFailures: n };
    return { type: "backoff", until: new Date(Date.parse(now) + INFRA_BACKOFF_MS[n - 1]).toISOString(), infraFailures: n };
  }
  if (end.end === "stopped" && stopsWentOn < STOPS_CONTINUED_MAX) return { type: "continue" };
  const why = end.end === "trigger-holds" ? "nothing to do, but the reason it ran still holds" : end.end === "stopped" ? stoppedWhy(end) : end.why;
  const n = tries.work + 1;
  if (n >= WORK_TRIES_MAX) return { type: "failed-twice", tries: n, why };
  return { type: "retry-now", try: n + 1, note: `Try ${n} failed: ${why}` };
}

/** What a diff that could not be read at `head` says, in the item's wait and its `cannot` question. */
export function unreadText(head: string, error: string): string {
  return `The diff at ${head.slice(0, 7)} could not be read: ${error}`;
}

/** Why a progress stop that does not go on failed the try, by whether the run that stopped had gone on from an earlier stop. */
function stoppedWhy(end: StoppedEnd): string {
  const limit = end.limit === "idle" ? "it showed no progress for too long" : "it reached the time limit of a session";
  return end.fromStop
    ? `the session went on from an earlier stop and was stopped again because ${limit}: ${end.error}`
    : `the session was stopped because ${limit}, and this task went on from such a stop once already: ${end.error}`;
}

/** Counts after a new head, a new instruction or an answer at `since`: both reset. */
export function resetTries(head: string | null, since: string | null): Tries {
  return { head, since, work: 0, infra: 0 };
}
