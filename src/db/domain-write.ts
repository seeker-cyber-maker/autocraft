// Writes that declare writer-lock domains (src/db/domains.ts) and may also run inside a caller's open write transaction.
import type { Db } from "./index.ts";

/**
 * A write under the domains `locks`. Inside an open write transaction it joins that transaction instead of failing the
 * nested-domain check: a transaction holding the writer lock shared under domains that do not cover `locks` runs again under
 * the writer lock exclusive (Db.requireWriter); one under the writer lock exclusive, or whose domains cover them, just goes on.
 * `why` names the state for that restart.
 */
export async function domainWrite<T>(db: Db, locks: readonly string[], why: string, fn: () => Promise<T>): Promise<T> {
  if (!db.inTransaction("write")) return await db.write(fn, { locks });
  db.requireWriter(why, locks);
  return await db.write(fn);
}
