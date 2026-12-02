// What the merge train tells the item core. The reducer applies each event to its item (`merge-event`); nothing else in the train
// writes item state. The batch-era events `held`, `behind-car` and `failed-alone` are gone: there is no direct merge to hold, a
// stacked car does not wait behind the one below, and a culprit is `ejected`.
import type { FailingTest, ItemKey } from "../../item/contract.ts";
import type { CloseWait, EjectSource } from "./types.ts";

/** The runner job a merge pass runs in: its id and resume count (jobs.resumes) at the pass. */
export type MergeJob = { id: number; resumes: number };

/**
 * What a started merge can be checked by: the pass's job for a car of one landed in that pass, or the car whose landing carries it
 * (live while that car is landing).
 */
export type MergeCall = { by: "job"; job: MergeJob } | { by: "batch"; batch: number };

/**
 * Where a PR stands: waiting in the queue for the close rule (`wait`), or in car `car`, which is car `index` of `of` counting from
 * the bottom, with about `minutesLeft` of CI left (rounded to 5; null before its CI started).
 */
export type CarPlace =
  | { in: "queue"; wait: CloseWait }
  | { in: "car"; car: number; index: number; of: number; minutesLeft: number | null };

export type MergeEvent =
  /** The default branch reached `sha` with the PR at `head` in it. `by`: the login the merge ran as; null for the app identity. */
  | { kind: "merged"; item: ItemKey; head: string; sha: string; by: string | null }
  /**
   * The landing was refused. `canClear`: it can clear by itself (wait github); otherwise only a person can satisfy it. `retryAt`: it
   * is tried again then. `main`: the default branch head the refusal was read at; it counts only while main stays there. `batch`:
   * the car whose landing was refused.
   */
  | { kind: "refused"; item: ItemKey; head: string; reason: string; canClear: boolean; retryAt?: string; main?: string; batch?: number }
  | { kind: "merge-started"; item: ItemKey; head: string; call: MergeCall }
  | { kind: "joined-car"; item: ItemKey; head: string; car: number; place: CarPlace & { in: "car" } }
  /** Left car `car` without landing: the car was superseded, invalidated or split, or the PR left the queue. Back to the queue. */
  | { kind: "left-car"; item: ItemKey; car: number; reason: string }
  /** Named as a culprit of car `car`'s failure and taken out: the PR goes to its CI fix with its approval kept. */
  | { kind: "ejected"; item: ItemKey; head: string; car: number; source: EjectSource; reason: string; failing: FailingTest[] }
  /** The PR does not merge onto `base` and has no resolution there: the core starts a conflict task onto that base. */
  | { kind: "needs-resolution"; item: ItemKey; head: string; base: string }
  /** The PR's place changed (queue wait, or car n of m and minutes left); the core's wait and status read it. */
  | { kind: "car-place"; item: ItemKey; head: string; place: CarPlace }
  /** The repo's queue runs dry (merge_dry_run): what the pass would have done with the item at `head`; nothing reached GitHub. */
  | { kind: "dry-run"; item: ItemKey; head: string; would: string };

/** A car's step. Each is sent as a re-check event keyed `ci`/`item` on `batch:<id>`. */
export type CarChange = "formed" | "ci-started" | "landed" | "dissolved";

/** One pass: what happened to each item, and each car that moved. */
export type TrainPassResult = { events: MergeEvent[]; cars: { repo: string; car: number; change: CarChange }[] };
