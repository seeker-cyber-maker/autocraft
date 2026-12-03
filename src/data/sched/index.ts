// What the idle-while-waiting check (src/sched/idle.ts) reads beside the dispatchers' own readings: whether build tasks wait, the
// requests that wait at a workspace claim and in the effect outbox, and the live workspaces with their bound call. One wave of 4
// statements.
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";

/** An item waiting on `pod` (src/item/contract.ts WaitRefs): `ref` workspace:<repo> or build:<repo>, `detail` the wait's JSON. */
export type IdlePodWait = { ref: string; since: string; detail: string | null };
/** A pending effect whose last try GitHub's write budget held back (src/effects/paced.ts): its result JSON names the budget. */
export type IdlePacedEffect = { id: number; createdAt: string; nextAt: string; result: string | null };
/** A workspace that holds or wants a slot, with the state of the remote call bound to it (null: none). */
export type IdleWorkspace = { id: number; envId: string; state: string; stateAt: string; lastCallAt: string | null; unprepared: boolean; callState: string | null };

export type IdleRows = {
  /** Build tasks queued since before the cutoff: how many. */
  build: { n: number };
  podWaits: IdlePodWait[];
  paced: IdlePacedEffect[];
  workspaces: IdleWorkspace[];
};

/** `waitedBefore`: requests count from this time back (ISO). */
export async function loadIdleRows(db: Db, o: { waitedBefore: string }): Promise<IdleRows> {
  const q = queryDb(db);
  const [count, podWaits, paced, workspaces] = await db.together(() => Promise.all([
    q.get(q.k.selectFrom("build_tasks").select((eb) => eb.fn.countAll<number>().as("n")).where("state", "=", "queued").where("queued_at", "<=", o.waitedBefore)),
    q.all(q.k.selectFrom("item_state").select(["wait_ref", "wait_since", "wait_detail"])
      .where("state", "=", "waiting").where("wait_kind", "=", "pod").where("wait_since", "<=", o.waitedBefore)),
    q.all(q.k.selectFrom("effects").select(["id", "created_at", "next_at", "result"]).where("state", "=", "pending").where("result", "like", "%\"paced\"%")),
    q.all(q.k.selectFrom("main.workspaces as w").leftJoin("main.remote_calls as c", "c.id", "w.remote_call_id")
      .select((eb) => ["w.id", "w.env_id", "w.state", "w.state_at", "w.last_call_at", eb.case().when("w.prepared", "is", null).then(1).else(0).end().as("unprepared"), "c.state as call_state"])
      .where("w.state", "in", ["requested", "starting", "seeding", "ready"])),
  ]));
  return {
    build: { n: Number(count?.n ?? 0) },
    podWaits: podWaits.map((r) => ({ ref: r.wait_ref as string, since: r.wait_since as string, detail: r.wait_detail })),
    paced: paced.map((r) => ({ id: Number(r.id), createdAt: r.created_at, nextAt: r.next_at, result: r.result })),
    workspaces: workspaces.map((r) => ({
      id: Number(r.id), envId: r.env_id, state: r.state, stateAt: r.state_at, lastCallAt: r.last_call_at, unprepared: Number(r.unprepared) === 1, callState: r.call_state ?? null,
    })),
  };
}
