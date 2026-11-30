// The outbox worker (design 3.6): sends due effects through src/github/write.ts, idempotently, retried by the infra rule. T1.7.
import type { Db } from "../db/index.ts";
import { claimEffect, dueEffects, hasEarlierPending, insertEffects, recordEffectFailed, settleEffect } from "../data/effects/index.ts";
import { loadItemRow, lockItemRow, writeItemRow } from "../data/item/index.ts";
import { itemId, type ItemKey } from "../item/contract.ts";
import { setting, SETTINGS } from "../data/control/index.ts";
import { onRegression } from "./followups.ts";
import { EFFECT_BACKOFF_MS, type Effect, type EffectKind, type EffectOutcome, type EffectRow } from "./contract.ts";
import { pacedBy, pacedResultOf } from "./paced.ts";
import { emit } from "../item/events.ts";
import { markChecksRerun } from "../data/mirror/index.ts";

export type EffectSender = (db: Db, row: EffectRow) => Promise<EffectOutcome>;

/** Adds effects to the outbox (inside the reducer's transaction); an effect whose key is there already is not added again. */
export async function enqueue(db: Db, effects: Effect[], at: string): Promise<number[]> {
  return insertEffects(db, effects, at);
}

/** How long a claimed effect is left to its worker before another run may send it again. */
export const EFFECT_LEASE_MS = 10 * 60_000;

/** Kinds that must not be sent while an older one of the item is backing off (a stale state line must not overwrite a newer one). */
const ORDERED_KINDS: readonly EffectKind[] = ["status-comment", "comment-edit"];
/** Kinds that no longer make sense once the item is waiting on a person or parked. */
const RUN_KINDS: readonly EffectKind[] = ["approve-runs", "rerun-failed", "restart-ci", "build-check"];

/**
 * Sends the due effects, each claimed first (a lease on next_at) so overlapping runs send a row once. A write GitHub's budget
 * or rate limit held back stays pending until the limit frees and counts no try. A thrown error is retried on the series; only
 * the writer's explicit `retry: false` is final. A failure past the last retry is an `effect-failed`
 * history line; it never changes the item's state. Does nothing while core_v2 is off.
 */
export async function runOutbox(db: Db, now: string, o?: { limit?: number; send?: EffectSender }): Promise<{ sent: number; failed: number; retried: number; paced: number }> {
  const out = { sent: 0, failed: 0, retried: 0, paced: 0 };
  if (!SETTINGS.coreV2.read(await setting(db, SETTINGS.coreV2.name))) return out;
  const send = o?.send ?? sendEffect;
  for (const row of await dueEffects(db, now, o?.limit ?? 50)) {
    if (ORDERED_KINDS.includes(row.effect.kind) && (await hasEarlierPending(db, row, now))) continue;
    const leaseUntil = new Date(Date.parse(now) + EFFECT_LEASE_MS).toISOString();
    if (!(await claimEffect(db, row.id, row.nextAt, leaseUntil))) continue;
    if (RUN_KINDS.includes(row.effect.kind)) {
      const it = await loadItemRow(db, row.effect.item);
      if (it && (it.state === "parked" || it.state === "asking")) {
        if (await settleDone(db, row, now, { skipped: `item is ${it.state}` })) out.sent++;
        continue;
      }
    }
    let outcome: EffectOutcome;
    try {
      outcome = await send(db, row);
    } catch (e) {
      // GitHub's write budget or rate limit held it back: no try counted, pending until the limit frees, and the limit named
      // for the items whose next step waits on it (src/item/next.ts pacedHold).
      const paced = pacedBy(e, Date.parse(now));
      if (paced) {
        const nextAt = new Date(paced.until).toISOString();
        if (await settleEffect(db, row.id, { state: "pending", tries: row.tries, nextAt, error: paced.reason, result: { paced: { ref: paced.ref, reason: paced.reason } } })) {
          out.paced++;
          // The item's step reads the limit now: its wait names it instead of the step it holds back.
          if (!wasPaced(row)) await recheckHeld(db, row, now);
        }
        continue;
      }
      outcome = { ok: false, error: e instanceof Error ? e.message : String(e), retry: true };
    }
    // What a filed issue starts is done before the row settles: a send that stops in between is sent again, finds the issue
    // by its marker, and repeats this, which is safe to repeat.
    if (outcome.ok && row.effect.kind === "open-issue") {
      try {
        outcome = { ok: true, result: await afterIssueFiled(db, row.effect, outcome.result, now) };
      } catch (e) {
        outcome = { ok: false, error: `the issue was filed; recording it failed: ${e instanceof Error ? e.message : String(e)}`, retry: true };
      }
    }
    if (outcome.ok) {
      if (await settleDone(db, row, now, outcome.result ?? null)) {
        out.sent++;
        // A write the limit held went through: the limit freed, so every item waiting on it is re-checked.
        const held = pacedResultOf(row.result);
        if (held) await emit(db, { kind: "github-budget", ref: held.ref, at: now, keys: [{ kind: "github", ref: held.ref }] });
      }
      continue;
    }
    const tries = row.tries + 1;
    if (outcome.retry && tries <= EFFECT_BACKOFF_MS.length) {
      const nextAt = new Date(Date.parse(now) + EFFECT_BACKOFF_MS[tries - 1]).toISOString();
      if (await settleEffect(db, row.id, { state: "pending", tries, nextAt, error: outcome.error, ...(wasPaced(row) ? { result: null } : {}) })) {
        out.retried++;
        if (wasPaced(row)) await recheckHeld(db, row, now);
      }
    } else {
      const failed = await db.write(async () => {
        if (!(await settleEffect(db, row.id, { state: "failed", tries, doneAt: now, error: outcome.error }))) return false;
        await recordEffectFailed(db, row, outcome.error, now);
        return true;
      });
      if (failed) {
        out.failed++;
        if (wasPaced(row)) await recheckHeld(db, row, now);
      }
    }
  }
  return out;
}

const wasPaced = (row: EffectRow): boolean => pacedResultOf(row.result) !== null;

/**
 * Settles a claimed effect as done. A rerun of failed runs is also marked on the PR's stored checks, in the same write: the
 * first checks read after it is a change of the PR even when GitHub shows the same reading (src/github/pr-checks.ts), which
 * ends the rerun in flight (src/item/facts.ts ciEffects).
 */
async function settleDone(db: Db, row: EffectRow, now: string, result: unknown): Promise<boolean> {
  return await db.write(async () => {
    if (!(await settleEffect(db, row.id, { state: "done", tries: row.tries, doneAt: now, result }))) return false;
    if (row.effect.kind === "rerun-failed") await markChecksRerun(db, row.effect.item, row.effect.head, now);
    return true;
  });
}

/** Kinds no next() wait sends (bookkeeping, often in bulk): their holding back changes no item's step. */
const NOT_WAITED_ON: readonly EffectKind[] = ["status-comment", "comment-edit", "notify", "assignment"];

/**
 * The item of an effect that GitHub's limit began or stopped holding back: a waiting item's step reads the change at once
 * (src/item/next.ts pacedHold). A write no wait sends, or an item that is not waiting, needs no step.
 */
async function recheckHeld(db: Db, row: EffectRow, now: string): Promise<void> {
  if (NOT_WAITED_ON.includes(row.effect.kind) || (await loadItemRow(db, row.effect.item))?.state !== "waiting") return;
  const { recheckItem } = await import("../item/reduce.ts");
  await recheckItem(db, row.effect.item, now, "recheck", { event: "github-budget" }).catch((e) => console.error(`core: ${itemId(row.effect.item)} not re-checked after a GitHub limit: ${e instanceof Error ? e.message : String(e)}`));
}

/**
 * A filed follow-up: the part it was filed for records the issue number, and a regression starts its automatic fix
 * (src/effects/followups.ts). Safe to repeat. Returns the write's result with what happened to the fix.
 */
async function afterIssueFiled(db: Db, effect: Extract<Effect, { kind: "open-issue" }>, result: unknown, now: string): Promise<unknown> {
  const number = (result as { number?: unknown } | null)?.number;
  if (typeof number !== "number") return result;
  const filedIn = (result as { repo?: unknown }).repo;
  if (effect.part !== undefined) await markFiled(db, effect.item, effect.part, number, typeof filedIn === "string" ? filedIn : effect.repo);
  if (!effect.regression) return result;
  return { ...(result as object), fix: await onRegression(db, effect.item, number, now) };
}

async function markFiled(db: Db, item: ItemKey, part: number, issue: number, repo?: string): Promise<void> {
  const filedIn = repo && repo !== item.repo ? repo : undefined;
  for (let i = 0; i < 3; i++) {
    const done = await db.write(async () => {
      const row = await lockItemRow(db, item);
      if (!row || row.parts.every((p) => p.n !== part || (p.filedAs === issue && p.filedIn === filedIn))) return true;
      return await writeItemRow(db, { ...row, parts: row.parts.map((p) => (p.n === part ? { ...p, filedAs: issue, ...(filedIn && { filedIn }) } : p)) }, row.version);
    });
    if (done) return;
  }
  throw new Error(`${itemId(item)}: part ${part} could not record issue #${issue}`);
}

/**
 * What the one sender calls for each effect kind: the wiring to src/github/write.ts (its grants, queriers and the person it
 * runs as) is installed once at start-up by the code that owns those. A kind with no writer is a failure that no retry helps.
 */
export type EffectWriters = { [K in EffectKind]?: (db: Db, effect: Extract<Effect, { kind: K }>, row: EffectRow) => Promise<unknown> };

/** Whether the writers were installed in this process (the effects step installs the real ones once). */
export const effectWritersInstalled = (): boolean => installed;

let writers: EffectWriters = {};
let installed = false;
export function installEffectWriters(w: EffectWriters): void {
  writers = w;
  installed = true;
}

/** Adds writers to the installed ones (a kind installed twice keeps the later one). */
export function addEffectWriters(w: EffectWriters): void {
  writers = { ...writers, ...w };
  installed = true;
}

/** The hidden marker a writer puts in the text it posts (comment, issue, PR) so a resend finds it first. */
export function effectMarker(row: EffectRow): string {
  return `<!-- autocraft-effect:${row.effect.key ?? `id-${row.id}`} -->`;
}

/**
 * Whether an earlier send of the row may have reached GitHub: it was tried and failed, or it was claimed before and its lease
 * ran out (a claim moves next_at off the time the row was added). Only then does a writer look for its marker first.
 */
export const mayHaveSent = (row: EffectRow): boolean => row.tries > 0 || row.nextAt !== row.createdAt;

/** Kinds that create something on GitHub; their text carries the marker (a red-main PR is also found by its branch, which names its head). */
const MARKED: readonly EffectKind[] = ["comment", "reply", "open-issue", "open-red-main-pr", "ask-author"];

/** The one sender: each effect kind through its writer, as the person it runs as. A missing writer before start-up wiring is retried. */
export const sendEffect: EffectSender = async (db, row) => {
  const kind = row.effect.kind;
  const write = writers[kind] as ((db: Db, e: Effect, row: EffectRow) => Promise<unknown>) | undefined;
  if (!write) return { ok: false, error: installed ? `no writer for ${kind}` : "effect writers are not installed yet", retry: !installed };
  let effect = row.effect;
  if (MARKED.includes(kind) && "body" in effect) effect = { ...effect, body: `${effect.body}\n\n${effectMarker(row)}` } as Effect;
  return { ok: true, result: (await write(db, effect, row)) ?? null };
};
