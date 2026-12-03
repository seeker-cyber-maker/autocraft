// A read of one item from GitHub that a person waits for (MCP read_item and get_item, a command on an item the mirror lacks): it
// is queued as a sync request, which the runner's webhook drain reads (src/github/webhooks.ts drainSyncRequests). The process
// that asks never writes the mirror itself.
import { setTimeout as sleep } from "node:timers/promises";
import type { Db } from "../db/index.ts";
import { hasSyncRequests, loadItemReads, requestReadsAfter } from "../data/mirror/index.ts";

const refText = (r: { repo: string; number: number }): string => `${r.repo}#${r.number}`;

/**
 * Queues a read of the item from GitHub that starts after `after` unless one is queued (the runner's webhook drain reads it), and waits
 * up to `waitMs` for it. A request that was there before may be a read under way at the call, which started too early: once it is
 * gone, another is queued. A call queues at most one: the drain also drops a read that gave no copy, so once that one is gone the
 * wait ends. The item's last read, whether it is that new, and `queued`: a read is still asked for.
 */
export async function readAfter(db: Db, r: { repo: string; number: number }, after: Date, waitMs: number): Promise<{ readAt: string | null; fresh: boolean; queued: boolean }> {
  const ref = refText(r);
  const ask = () => db.fresh(() => requestReadsAfter(db, [{ ref, after: after.toISOString() }], new Date().toISOString()));
  const lastRead = async (): Promise<string | null> => (await db.fresh(() => loadItemReads(db, [r]))).get(ref) ?? null;
  // Freshness is by requestReadsAfter's rule: a read that started after `after`.
  const isFresh = (at: string | null): boolean => at !== null && Date.parse(at) > after.getTime();
  const until = Date.now() + waitMs;
  const first = await ask();
  let queued = first.stale.length > 0, own = first.asked.length > 0;
  while (queued && Date.now() < until) {
    await sleep(Math.min(500, until - Date.now()));
    if (own) {
      queued = (await db.fresh(() => hasSyncRequests(db, r))) && !isFresh(await lastRead());
    } else {
      const next = await ask();
      queued = next.stale.length > 0;
      own = next.asked.length > 0;
    }
  }
  const readAt = await lastRead();
  const fresh = isFresh(readAt);
  return { readAt, fresh, queued: !fresh && queued };
}

/** How long a person's request waits for the read of an item the mirror lacks. */
export const MISSING_READ_WAIT_MS = 20_000;
/** How long after that read the caller looks for the item: the item core's row comes from the mirror write's events right after it commits. */
const SETTLE_MS = 2_000;

/**
 * An item the mirror has no copy of that a person named: reads it from GitHub through the drain (readAfter, where any read at all
 * will do, so an item read before is not queued again), then looks for it with `load` for a moment. `pending`: the read did not
 * finish in `waitMs`; else a null `found` means GitHub gave no copy, or the copy is of an item AutoCraft does not take up.
 */
export async function readMissing<T>(db: Db, r: { repo: string; number: number }, load: () => Promise<T | null>, waitMs: number): Promise<{ found: T | null; pending: boolean }> {
  const read = await readAfter(db, r, new Date(0), waitMs);
  if (!read.fresh) return { found: null, pending: read.queued };
  const until = Date.now() + SETTLE_MS;
  for (;;) {
    const found = await db.fresh(load);
    if (found !== null || Date.now() >= until) return { found, pending: false };
    await sleep(Math.min(200, Math.max(1, until - Date.now())));
  }
}
