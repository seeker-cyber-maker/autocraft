// Core v2 contract: the one adapter between the core and the kept merge mechanics (design 4.2). The core hands src/merge
// each repo's queue of ready items; src/merge reports what it did as events, which the reducer applies. Nothing in
// src/merge reads the core's state any other way.
import type { Db } from "../db/index.ts";
import { setting, SETTINGS } from "../data/control/index.ts";
import { runsAs, type FailingTest, type ItemKey, type MergeStarted, type ResolutionConflict } from "../item/contract.ts";
import { guardQueuedBatch, guardQueuedMerge } from "../github/guard.ts";
import { sizeOf } from "../core/rules.ts";
import type { Identity } from "../github/identity.ts";
import { loadJobs } from "../data/jobs/index.ts";
import { loadLanding, type Resolution } from "../data/landing/index.ts";
import { mergeQueueRows } from "../data/item/index.ts";
import { compareQueueRank } from "./rank.ts";
import { getBatch, loadBatchRun, loadBatches } from "../data/merge/index.ts";
import { ACTIVE_BATCH, BLOCKED_BY_REVIEW, CLOSED_BY_PERSON, type BatchView } from "../data/merge/types.ts";
import type { ItemRow } from "../item/contract.ts";
import { release, take } from "../runner/leases.ts";
import { loadItems } from "../data/mirror/index.ts";
import { mergeDirect, PERSON_REFUSAL, type MergeDeps } from "./index.ts";
import { directHold, runTrain, type BatchDeps, type DirectHold } from "./batch.ts";
import type { BatchCand, MemberInfo, MergePick, MergeSource, MergeVerdict } from "./source.ts";

/** A queued item, as next() put it in the queue (`ItemRow.mergeQueued`) with the row's approver and rank. */
export type MergeQueueEntry = {
  item: ItemKey;
  head: string;
  /** The login the merge runs as (`runsAs(row)`); null: the app identity, for an item the automatic merge rule approved. */
  approver: string | null;
  /** Ordered by rank: a red-main PR first, then weight (higher first), then start order. */
  rank: { redMain: boolean; weight: number; startedAt: string };
  /** next()'s mode `direct`: CI at the head is fresh (src/merge/fresh.ts), merge at once; otherwise the next batch. */
  fresh: boolean;
  /** A red-main PR's targets: its CI merges when these are fixed and nothing new fails. */
  redMain: FailingTest[] | null;
  /**
   * The conflict resolution AutoCraft made on its own side for the head (PrFacts.landing): a batch merges the head with it. Null
   * when there is none.
   */
  resolution: Resolution | null;
};

/** One repo's queue, in rank order. Items left out since the last queue leave any batch at its next safe point. */
export type MergeQueue = { repo: string; entries: MergeQueueEntry[] };

/** The runner job a merge pass runs in: its id and resume count (jobs.resumes) at the pass. */
export type MergeJob = { id: number; resumes: number };

/**
 * What a started merge call can be checked by (`mergeCallLive`): the pass's job for a call made in that pass (live while
 * the job runs and has not resumed since), or the batch whose landing carries it (live while that batch is landing).
 */
export type MergeCall = { by: "job"; job: MergeJob } | { by: "batch"; batch: number };

/**
 * What the merge mechanics did with an item. The reducer applies each as an item event (`merge-event`). This is the one
 * channel for a refused merge and a missing token (design 3.6); the `request-merge` effect never reports them.
 */
export type MergeEvent =
  /** `by`: the login the merge ran as; null for the app identity (an item the automatic merge rule approved). */
  | { kind: "merged"; item: ItemKey; head: string; sha: string; by: string | null }
  /**
   * `canClear`: the reason can clear by itself (wait github); otherwise only a person can satisfy it (ask cannot). `retryAt`: the
   * merge is tried again then (wait backoff), for a refusal no event on the item would clear; `stale`: the PR's CI does not hold on
   * the default branch as it is (behind a branch that must be up to date, or CI ran on an older one), so it goes to the next batch.
   * `main`: the PR's CI did not let it merge, judged against the default branch as src/merge/ci-state.ts mainMark read it. `required`:
   * with `main`, the checks GitHub's branch protection requires that fail only where the default branch fails. `conflict`: the PR's
   * conflict resolution `commit` does not merge with the default branch at `main`, so the core makes a new one.
   */
  | { kind: "refused"; item: ItemKey; head: string; reason: string; canClear: boolean; missingToken?: boolean; retryAt?: string; stale?: true; main?: string; required?: string[]; conflict?: ResolutionConflict }
  | { kind: "merge-started"; item: ItemKey; head: string; call: MergeCall }
  | { kind: "joined-batch"; item: ItemKey; batch: number; ref: string }
  /** Waiting behind the car ahead in the train. */
  | { kind: "behind-car"; item: ItemKey; batch: number; ahead: number }
  | { kind: "left-batch"; item: ItemKey; batch: number; reason: string }
  /** Failed alone in a red batch: the member goes to ci-fix with its approval kept. */
  | { kind: "failed-alone"; item: ItemKey; batch: number; failing: FailingTest[] };

/** A batch's step in the train. Each is sent as a `batch-changed` re-check event, keyed `ci`/`item` on `batch:<id>`. */
export type BatchChange = "formed" | "ci-started" | "landed" | "dissolved";

/** One pass: what happened to each item, and each batch that moved. */
export type MergePass = { events: MergeEvent[]; batches: { repo: string; batch: number; change: BatchChange }[] };

/** Applies one merge event through the reducer (`merge-event`) and resolves once it is written. */
export type ApplyMergeEvent = (e: MergeEvent) => Promise<void>;

export interface MergeAdapter {
  /**
   * Hands the repo's queue to the merge mechanics, in the runner job `job`; returns what they did in this pass. The queue is read under
   * the repo's lease, so every entry (head, mode, approver, rank, red main) is the one next() last wrote. With `apply` each event is
   * applied through it as it happens, and awaited before the mechanics go on (a merge call's `merge-started` before the call), and
   * `events` comes back empty; without it the events come back in `events`.
   */
  run(db: Db, repo: string, job: MergeJob, apply?: ApplyMergeEvent): Promise<MergePass>;
}

/**
 * The seams of one pass: the merge and batch mechanics' own dependencies (GitHub, git, the merge command, the clock), the log, and
 * `apply` (as `MergeAdapter.run`'s).
 */
export type PassDeps = { merge?: MergeDeps; batch?: BatchDeps; log?: (line: string) => void; apply?: ApplyMergeEvent };

/** The adapter over src/merge: the queue's fresh PRs merge directly, the stale ones go to the repo's train. */
export const mergeAdapter: MergeAdapter = {
  run: (db, repo, job, apply) => runQueue(db, repo, job, apply ? { apply } : {}),
};

const refOf = (repo: string, n: number) => `${repo}#${n}`;
const asOf = (approver: string | null): Identity => (approver === null ? "app" : `user:${approver}`);
const pathOf = (e: MergeQueueEntry): "rule" | "maintainer" => (e.approver === null ? "rule" : "maintainer");

/** Batch endings that hold their members until a person answers or the member's head moves: a person closed the batch PR, or requested changes on it. */
const HELD_ENDS: readonly string[] = [CLOSED_BY_PERSON, BLOCKED_BY_REVIEW];
const heldEnd = (b: BatchView): boolean => b.state === "failed" && HELD_ENDS.includes(b.summary ?? "");

/**
 * The merge source over the item core's queue (src/merge/source.ts). The queue holds only items next() found ready, so every verdict
 * is the queue's: in it at the same head, made as its approver. The write grants read item_state again at the write. `active`: the
 * repo's active batches at the start of the pass.
 */
export function queueSource(db: Db, queue: MergeQueue, active: readonly BatchView[], hold: DirectHold | null = null): MergeSource {
  const { repo } = queue;
  const at = new Map(queue.entries.map((e) => [e.item.number, e]));
  const batched = membership(active);
  /** Fresh PRs the direct merges held back this pass (directHold): batched like stale ones. */
  const toCar = new Set<number>();
  const queuedAt = (number: number, head: string): MergeQueueEntry | null => {
    const e = at.get(number);
    return e && e.head === head ? e : null;
  };
  /** Members a batch of this pass ended as held (HELD_ENDS), at the head it batched: no new car takes them in the same pass. */
  const heldNow = async (): Promise<Set<number>> => {
    if (!active.length) return new Set();
    const ended = await loadBatches(db, active.map((b) => b.id));
    return new Set([...ended.values()].filter(heldEnd).flatMap((b) => b.members.filter((m) => queuedAt(m.number, m.head_oid)).map((m) => m.number)));
  };
  return {
    discussionHolds: false,
    batchBuilds: true,
    // A PR already in a car stays there: it lands with its car. A red-main PR goes first (design 4.2), whatever order the queue came in.
    // A fresh PR whose merge would make the CI of the car that lands next stale once more (directHold) goes to the next car instead.
    async direct() {
      const picks = queue.entries.filter((e) => e.fresh && !batched.has(e.item.number))
        .sort((a, b) => Number(b.redMain !== null) - Number(a.redMain !== null))
        .map((e): MergePick => ({ number: e.item.number, head: e.head, path: pathOf(e), staleOk: false, ci: "", mergeable: "" }));
      if (!hold) return picks;
      const out: MergePick[] = [];
      for (const p of picks) if (await hold(p)) toCar.add(p.number); else out.push(p);
      return out;
    },
    async batchable(taken) {
      const held = await heldNow();
      const stale = queue.entries.filter((e) => (!e.fresh || toCar.has(e.item.number)) && !taken.has(e.item.number) && !held.has(e.item.number));
      if (!stale.length) return [];
      const items = await loadItems(db, stale.map((e) => e.item), "pr");
      return stale.map((e): BatchCand => {
        const i = items.get(refOf(repo, e.item.number));
        const lines = (i?.additions ?? 0) + (i?.deletions ?? 0);
        return { number: e.item.number, head: e.head, size: sizeOf(lines), lines, ...(e.redMain ? { alone: true } : {}) };
      });
    },
    async verdicts(items) {
      return new Map(items.map((i): [number, MergeVerdict] => {
        const e = queuedAt(i.number, i.head);
        return [i.number, e ? { ok: true, as: asOf(e.approver) } : { ok: false, why: `not in the merge queue at ${i.head.slice(0, 7)}` }];
      }));
    },
    async keep(members) {
      const out = new Map<number, MemberInfo>();
      for (const m of members) {
        const e = queuedAt(m.number, m.head_oid);
        if (e) out.set(m.number, { path: pathOf(e), ci: null, mergeable: null });
      }
      return out;
    },
    outside: async () => [],
    // A batch never changes a member's lines (design 4.2, bisect without a model): a PR that conflicts with the members before it waits
    // for the next car, and once they land its conflict with the default branch starts a `conflict` task through the gate (2.7 check 13).
    // A PR whose branch cannot take that merge brings the gated resolution with it (`resolution`).
    notFixable: async () => "conflicts with the members before it: resolved by a conflict task once they land, not in the batch",
    redMain: (number) => at.get(number)?.redMain ?? null,
    resolution: async (number, head) => queuedAt(number, head)?.resolution ?? null,
    grant: (ref, live) => guardQueuedMerge(db, { repo, number: ref.number }, ref.head, live),
    batchGrant: (batch, members, live) => guardQueuedBatch(db, { repo, number: batch.number, head: batch.head }, members, live),
  };
}

/** Each member of an active batch, by PR number: the batch and the member's batched head. */
const membership = (active: readonly BatchView[]): Map<number, { batch: BatchView; head: string }> =>
  new Map(active.flatMap((b) => b.members.map((m) => [m.number, { batch: b, head: m.head_oid }] as const)));

/** Repos with a pass running in this process: a second pass of the same job would hold the lease too. */
const passing = new Set<string>();
/** The lease of a repo's queue: one pass at a time merges or batches into its default branch (owner, 11-26). */
const queueLease = (repo: string) => `merge-queue:${repo}`;
/** A queue row as one entry of it: its head and when next() queued it, so a row queued again at the same head reads as new. */
const markOf = (r: ItemRow): string => `${r.item.number}@${r.mergeQueued!.head}@${r.mergeQueued!.at}`;
/** Rounds of one pass before it leaves the rest to the next request; only a loop bug reaches it (each round needs new rows). */
const MAX_ROUNDS = 20;

/**
 * One merge pass over the repo's queue, in the runner job `job`: fresh PRs merge directly, then the train advances and takes the stale
 * ones (all of them in one car, up to the batch size, built on the car ahead). What happened comes back as merge events (through
 * `deps.apply` when given): each direct merge's start and result as the mechanics report them, a landing batch's start before its
 * merge call, and batch membership read from the batch tables before and after the pass.
 *
 * Only one pass runs per repo (a lease, and a lock in this process). A pass that finds the repo's pass running returns at once: the
 * running pass reads the queue again once it is done and runs another round for any row queued meanwhile, so no request is lost.
 */
export async function runQueue(db: Db, repo: string, job: MergeJob, deps: PassDeps = {}): Promise<MergePass> {
  const log = deps.log ?? console.log;
  // Until the cut-over the planner merges; the item core's queue acts only once it is switched on.
  if (!SETTINGS.coreV2.read(await setting(db, SETTINGS.coreV2.name))) { log(`merge ${repo}: the item core is off; its queue is not merged`); return { events: [], batches: [] }; }
  const events: MergeEvent[] = [];
  const apply: ApplyMergeEvent = deps.apply ?? (async (e) => { events.push(e); });
  const batches: MergePass["batches"] = [];
  const busy = () => log(`merge ${repo}: another pass is merging this repo's queue; it takes up what was queued meanwhile`);
  if (passing.has(repo)) { busy(); return { events, batches }; }
  passing.add(repo);
  try {
    for (let round = 1; ; round++) {
      if (!await take(db, queueLease(repo), job.id, "merge")) { busy(); break; }
      let seen: Set<string>;
      try {
        // The rows read under the lease are the whole queue of this round: next() may have changed a row's mode, approver or rank at
        // the same head since any earlier read, and a row queued after this read is a new round's.
        const rows = await mergeQueueRows(db, repo);
        seen = new Set(rows.map(markOf));
        batches.push(...await onePass(db, await rankedQueue(db, repo, rows), job, apply, deps, log));
      } finally {
        await release(db, queueLease(repo), job.id);
      }
      if (!(await mergeQueueRows(db, repo)).some((r) => !seen.has(markOf(r)))) break;
      if (round >= MAX_ROUNDS) { log(`merge ${repo}: the queue still changed after ${round} rounds; the rest waits for the next pass`); break; }
    }
  } finally {
    passing.delete(repo);
  }
  return { events, batches };
}

/** One round of a pass, under the repo's lease: direct merges, then the train; returns each batch that moved. */
async function onePass(db: Db, queue: MergeQueue, job: MergeJob, apply: ApplyMergeEvent, deps: PassDeps, log: (line: string) => void): Promise<MergePass["batches"]> {
  const { repo } = queue;
  const batches: MergePass["batches"] = [];
  const key = (number: number): ItemKey => ({ repo, number });
  const before = (await loadBatchRun(db, repo)).active;
  const was = membership(before);
  const source = queueSource(db, queue, before, await directHold(db, repo, deps.batch, log));
  await mergeDirect(db, source, { repo, dryRun: false, by: "pipeline", report: apply, call: { by: "job", job } }, log, deps.merge);
  // A landing batch's members are working from right before its merge call until the batch ends.
  const onLanding = async (b: BatchView, members: readonly { number: number; head_oid: string }[]) => {
    for (const m of members) await apply({ kind: "merge-started", item: key(m.number), head: m.head_oid, call: { by: "batch", batch: b.id } });
  };
  const train = await runTrain(db, source, { repo, by: "pipeline", onLanding }, log, deps.batch);
  const after = (await loadBatchRun(db, repo)).active;
  const now = membership(after);
  const ended = await loadBatches(db, before.filter((b) => !after.some((a) => a.id === b.id)).map((b) => b.id));
  const why = (b: BatchView) => b.summary ?? `the batch ended (${b.state})`;
  const alone = new Map(train.alone.map((a) => [`${a.batch}:${a.number}`, a.failing]));

  // Members of a batch that ended: landed, failed alone, held by a person, or back in the queue (unless a rebuild took them, below).
  for (const [number, m] of was) {
    const end = ended.get(m.batch.id);
    if (!end) continue;
    if (end.state === "merged") {
      // The batch PR merges as the app (guardQueuedBatch makes the grant with no `as`), whoever approved its members.
      await apply({ kind: "merged", item: key(number), head: m.head, sha: end.merge_sha ?? "", by: null });
      continue;
    }
    const failing = alone.get(`${end.id}:${number}`);
    if (failing) { await apply({ kind: "failed-alone", item: key(number), batch: end.id, failing }); continue; }
    // A person closed the batch PR or requested changes on it: only a person clears that, so the member asks instead of joining the next car.
    if (heldEnd(end)) {
      const pr = end.pr_number ? `#${end.pr_number}` : end.branch;
      const reason = end.summary === CLOSED_BY_PERSON ? `a person closed the batch PR ${pr}` : `a maintainer requested changes on the batch PR ${pr}`;
      await apply({ kind: "refused", item: key(number), head: m.head, reason, canClear: false });
      continue;
    }
    await apply({ kind: "left-batch", item: key(number), batch: end.id, reason: why(end) });
  }
  // A landing whose merge call did not merge leaves its batch active: its members are no longer in flight, and the car tries again,
  // unless only a person can clear the refusal (a required review of the batch PR, a ruleset): then its members ask.
  for (const b of after.filter((x) => train.landing.includes(x.id))) {
    const reason = `the batch PR did not merge: ${why(b)}`;
    for (const m of b.members) await apply({ kind: "refused", item: key(m.number), head: m.head_oid, reason, canClear: !PERSON_REFUSAL.test(reason) });
  }
  // PRs whose conflict resolution no longer merges with the default branch: the core resolves the conflict again.
  for (const u of train.unresolved) {
    await apply({ kind: "refused", item: key(u.number), head: u.head, reason: `its conflict resolution does not merge with the default branch at ${u.main.slice(0, 8)}`, canClear: true, stale: true, conflict: { main: u.main, commit: u.commit } });
  }
  // Members now in a car they were not in before: joined, and behind the car ahead while that one is in flight.
  for (const [number, m] of now) {
    const prev = was.get(number);
    if (prev?.batch.id === m.batch.id) continue;
    if (prev && !ended.has(prev.batch.id)) await apply({ kind: "left-batch", item: key(number), batch: prev.batch.id, reason: "moved to another car" });
    await apply({ kind: "joined-batch", item: key(number), batch: m.batch.id, ref: m.batch.branch });
    const ahead = m.batch.below_id ?? null;
    if (ahead !== null && after.some((b) => b.id === ahead)) await apply({ kind: "behind-car", item: key(number), batch: m.batch.id, ahead });
  }
  // Each batch that moved: formed, its CI started (its PR opened), landed or dissolved.
  for (const b of after) {
    const prev = before.find((x) => x.id === b.id);
    if (!prev) batches.push({ repo, batch: b.id, change: "formed" });
    // The one rerun of a red batch's failed runs starts its CI again: its members' waits name the rerun.
    else if ((prev.state === "checking" && b.state === "open") || (!Number(prev.ci_reruns ?? 0) && Number(b.ci_reruns ?? 0) > 0)) batches.push({ repo, batch: b.id, change: "ci-started" });
  }
  for (const b of ended.values()) batches.push({ repo, batch: b.id, change: b.state === "merged" ? "landed" : "dissolved" });
  return batches;
}

/**
 * Whether a started merge call is still live, from the merge mechanics' own records, never from item_state: a `job` call
 * while that job is running with the same resume count (src/data/jobs), a `batch` call while that batch is landing (the
 * batch tables). The facts (`MergeFacts.inFlight`) and the sweep's I2 check (`invariants`, src/item/sweep.ts) read it.
 */
export async function mergeCallLive(db: Db, started: MergeStarted): Promise<boolean> {
  const call = started.call;
  if (call.by === "job") {
    const j = (await loadJobs(db, [call.job.id])).get(call.job.id);
    return !!j && j.state === "running" && Number(j.resumes) === call.job.resumes;
  }
  // A batch lands from an active state; once it ended, the call's result is in the batch row (merged) or it is lost.
  const b = await getBatch(db, call.batch);
  return !!b && ACTIVE_BATCH.includes(b.state);
}

/**
 * The repo's queue: the rows whose last next() was `merge` (`item_state.merge_head` set), ranked: a red-main PR first, then weight
 * (higher first), then start order. A projection of next()'s results; it judges no readiness of its own (design 4.1 lives in next() only).
 */
export async function queueOf(db: Db, repo: string): Promise<MergeQueue> {
  return await rankedQueue(db, repo, await mergeQueueRows(db, repo));
}

/** The queue of `rows` with each queued head's conflict resolution, which the core keeps for the merge (src/data/landing). */
async function rankedQueue(db: Db, repo: string, rows: readonly ItemRow[]): Promise<MergeQueue> {
  return rankQueue(repo, rows, await loadLanding(db, rows.map((r) => ({ ...r.item, head: r.mergeQueued!.head }))));
}

/** The queue of the repo's rows in the merge queue (`mergeQueueRows`), ranked as `queueOf` says, with each head's resolution. */
function rankQueue(repo: string, rows: readonly ItemRow[], landing: ReadonlyMap<string, { resolution: Resolution | null }>): MergeQueue {
  if (!rows.length) return { repo, entries: [] };
  const entries = rows.map((r): MergeQueueEntry => ({
    item: r.item, head: r.mergeQueued!.head,
    approver: runsAs(r),
    rank: { redMain: r.redMain !== null, weight: r.weight, startedAt: r.started?.at ?? r.mergeQueued!.at },
    fresh: r.mergeQueued!.mode === "direct", redMain: r.redMain,
    resolution: landing.get(refOf(repo, r.item.number))?.resolution ?? null,
  }));
  entries.sort((a, b) => compareQueueRank({ rank: a.rank, number: a.item.number }, { rank: b.rank, number: b.item.number }));
  return { repo, entries };
}
