// The fence of a process that works as the leader of a role (src/db/leader.ts). Every write transaction it opens on
// Postgres takes the role's fence lock shared and then checks that the role's lease (`leader_leases`) still has the epoch
// this process won. A later winner takes the fence lock exclusive before it moves the epoch, so each write of a process
// that lost its lease committed before the move or fails. Child processes inherit the fence through AUTOCRAFT_FENCE, so a
// job's writes are fenced with its runner's.
import { envVar } from "../env.ts";
import type { Db } from "./index.ts";
import { queryDb } from "./query-db.ts";

export type LeaderRole = "runner" | "periodic";
export const LEADER_ROLES: readonly LeaderRole[] = ["runner", "periodic"];

/** First key of the fence locks, taken as two 32-bit keys (this, the role's number): a space apart from the other advisory locks. */
const FENCE_LOCK = 0x61636665; // "acfe"
const roleKey = (role: LeaderRole): number => LEADER_ROLES.indexOf(role) + 1;

/** The call a takeover of `role` runs before it moves the epoch: it waits for every fenced write under way to end. */
export const takeoverLockSql = (role: LeaderRole): string => `pg_advisory_xact_lock(${FENCE_LOCK}, ${roleKey(role)})`;

/** SQLSTATE of a write refused by the fence. */
export const FENCED_CODE = "ACF01";

export type Fence = { role: LeaderRole; epoch: number };

/** undefined: not read from the environment yet. */
let fence: Fence | null | undefined;

function parseFence(v: string | undefined): Fence | null {
  const m = /^(runner|periodic):([1-9][0-9]{0,15})$/.exec(v ?? "");
  return m ? { role: m[1] as LeaderRole, epoch: Number(m[2]) } : null;
}

/** Fences this process's writes, and those of the processes and worker threads it starts from now on, to `f` (null: none). */
export function setFence(f: Fence | null): void {
  fence = f;
  if (f) process.env.AUTOCRAFT_FENCE = `${f.role}:${f.epoch}`;
  else delete process.env.AUTOCRAFT_FENCE;
}

export function currentFence(): Fence | null {
  if (fence === undefined) fence = parseFence(envVar("FENCE"));
  return fence;
}

/**
 * The statements a write transaction runs after its other locks (empty when the process has no fence): the fence lock
 * shared, then the epoch check, which as a statement of its own reads the lease as committed once the lock is held. The
 * role and epoch are checked values, so they go in as literals; nothing has parameters, and it runs in the BEGIN round trip.
 * A serializable write reads the lease in its snapshot, which it takes after the write gate (src/db/write-mode.ts); the
 * takeover holds the gate exclusive, so that snapshot holds the epoch it committed.
 */
export function fenceSql(): string {
  const f = currentFence();
  if (!f) return "";
  return `; SELECT pg_advisory_xact_lock_shared(${FENCE_LOCK}, ${roleKey(f.role)}); DO $fence$BEGIN IF NOT EXISTS (SELECT 1 FROM leader_leases WHERE role = '${f.role}' AND epoch = ${f.epoch}) THEN `
    + `RAISE EXCEPTION 'this process no longer leads the ${f.role}: another copy took over' USING ERRCODE = '${FENCED_CODE}'; END IF; END$fence$`;
}

/** Whether `e` is a write the fence refused. */
export const isFenced = (e: unknown): boolean => (e as { code?: unknown } | null)?.code === FENCED_CODE;

export class FencedError extends Error {
  readonly code = FENCED_CODE;
}

/**
 * Throws a FencedError when this process's fence no longer holds: for actions outside the database (Kubernetes calls).
 * Does nothing without a fence or on SQLite, where nothing is fenced.
 */
export async function assertFence(db: Db): Promise<void> {
  const f = currentFence();
  if (!f || db.dialect !== "postgres") return;
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("leader_leases").select("epoch").where("role", "=", f.role));
  if (r === undefined || Number(r.epoch) !== f.epoch) throw new FencedError(`this process no longer leads the ${f.role}: another copy took over`);
}
