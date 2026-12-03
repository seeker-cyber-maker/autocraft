// One git fetch per cached clone at a time, across every process that shares the clone directory (the runner's job
// processes, the periodic container, a pod mounting the same volume). git takes no repository-wide lock for a fetch, so
// concurrent fetches into one clone each negotiate from the same refs and each download and index the history the clone
// lacks: N jobs fetching a large repository into a fresh clone do that work N times at once.
//
// The lock is a file created exclusively, kept fresh by its holder's heartbeat. Liveness is read from the heartbeat
// alone, not from a pid: the processes sharing the clone may sit in different pid namespaces (containers of one pod,
// pods on one volume). A lock whose heartbeat stopped is taken over; a holder whose event loop stalled past that point
// only lets a second fetch run beside its own, which git tolerates.
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

/** The fetch lock's file name inside a clone. */
export const FETCH_LOCK = "autocraft-fetch.lock";

export type FetchLockOpts = { pollMs?: number; heartbeatMs?: number; staleMs?: number; maxWaitMs?: number };

const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

/**
 * Runs `fn` while holding the lock file `path`, waiting for any other holder first. The lock only saves work, so `fn` runs
 * without it when it could not be taken: after `maxWaitMs` (60 s) of waiting, or when the file system refuses the lock file.
 */
export async function withFileLock<T>(path: string, fn: () => Promise<T>, o: FetchLockOpts = {}): Promise<T> {
  let release: (() => void) | null = null;
  try {
    release = await acquire(path, o);
  } catch (e) {
    warnOnce(path, e);
  }
  try {
    return await fn();
  } finally {
    release?.();
  }
}

let warned = false;
function warnOnce(path: string, e: unknown): void {
  if (warned) return;
  warned = true;
  console.warn(`fetch lock ${path} unavailable, fetching without it: ${(e as Error).message ?? e}`);
}

/** When this process last released each lock, for the hand-over to waiters. */
const released = new Map<string, number>();

async function acquire(path: string, o: FetchLockOpts): Promise<(() => void) | null> {
  const poll = o.pollMs ?? 200, beat = o.heartbeatMs ?? 5_000, stale = o.staleMs ?? 30_000;
  const until = Date.now() + (o.maxWaitMs ?? 60_000);
  // Waiters mark this file each time they look; a process that just released the lock while others wait lets one of
  // them take it before trying again, so a loop of fetches cannot keep it from them.
  const waiting = `${path}.waiting`;
  mkdirSync(dirname(path), { recursive: true });
  const token = randomBytes(8).toString("hex");
  if (Date.now() - (released.get(path) ?? 0) < 1_000 && Date.now() - mtimeOf(waiting) < 1_000) await sleep(2 * poll + Math.floor(Math.random() * poll));
  for (;;) {
    const release = create(path, token, beat);
    if (release) return release;
    if (takeOver(path, stale)) continue;
    if (Date.now() >= until) return null;
    try {
      writeFileSync(waiting, "");
    } catch {
      // only the hand-over is lost
    }
    await sleep(poll + Math.floor(Math.random() * poll));
  }
}

/** The lock file made with `token`, and its release; null when another holder has it. */
function create(path: string, token: string, beat: number): (() => void) | null {
  let fd: number;
  try {
    fd = openSync(path, "wx");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return null;
    throw e;
  }
  try {
    writeSync(fd, token);
    // The heartbeat's clock, not the file server's: a skewed server clock must not make a new lock look stale.
    const now = new Date();
    utimesSync(path, now, now);
  } catch (e) {
    closeSync(fd);
    try {
      unlinkSync(path);
    } catch {
      // gone already
    }
    throw e;
  }
  closeSync(fd);
  const timer = setInterval(() => {
    try {
      const now = new Date();
      utimesSync(path, now, now);
    } catch {
      // taken over or removed: the release below finds out
    }
  }, beat);
  timer.unref();
  return () => {
    clearInterval(timer);
    released.set(path, Date.now());
    try {
      if (readFileSync(path, "utf8") === token) unlinkSync(path);
    } catch {
      // already gone
    }
  };
}

/**
 * Removes the lock when its heartbeat stopped. It is first renamed to a name of this process's own, so of two waiters
 * that both found it stale only one gets it; that one checks the file it got is still the stale one, and puts back a
 * lock made in between.
 */
function takeOver(path: string, stale: number): boolean {
  if (Date.now() - mtimeOf(path) <= stale) return false;
  const mine = `${path}.stale-${randomBytes(4).toString("hex")}`;
  try {
    renameSync(path, mine);
  } catch {
    return !existsSync(path); // released or taken over by another waiter: try again at once
  }
  try {
    if (Date.now() - statSync(mine).mtimeMs <= stale) linkSync(mine, path);
  } catch {
    // a newer lock is already in place
  }
  try {
    unlinkSync(mine);
  } catch {
    // gone already
  }
  return true;
}

function mtimeOf(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return Number.NEGATIVE_INFINITY;
  }
}

/** How long a finished fetch is remembered for waiters that asked before it started. */
const REMEMBER_MS = 10 * 60_000;

/**
 * Whether a fetch with these exact arguments started after `since` and succeeded: it brought what a caller asking at
 * `since` would have got. Read under the clone's lock.
 */
export function fetchedSince(record: string, key: string, since: number): boolean {
  const at = readRecord(record)[key];
  return at !== undefined && at > since;
}

/** Notes a successful fetch with these arguments that started at `started`. Written under the clone's lock. */
export function noteFetched(record: string, key: string, started: number): void {
  const now = Date.now();
  const kept = Object.fromEntries(Object.entries(readRecord(record)).filter(([, at]) => now - at < REMEMBER_MS));
  kept[key] = started;
  try {
    const tmp = `${record}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(kept));
    renameSync(tmp, record);
  } catch {
    // only a later identical fetch is lost
  }
}

function readRecord(record: string): Record<string, number> {
  try {
    const v: unknown = JSON.parse(readFileSync(record, "utf8"));
    return v && typeof v === "object" ? (v as Record<string, number>) : {};
  } catch {
    return {};
  }
}

/**
 * Age past which a git lock file or temporary pack in a clone is a leftover of a killed git process: git holds its locks for
 * moments, and a fetch's temporary pack lives only while that fetch runs. The clones outlive the processes (a persistent
 * volume), so without this a SIGKILLed git would leave the clone refusing ref updates for good.
 */
export const LEFTOVER_MS = 2 * 60_000;

/** Removes the git lock file `path` named in an "Unable to create '…lock'" error when it is inside `dir` and a leftover. */
export function clearLeftoverLock(dir: string, path: string, now = Date.now()): boolean {
  const p = resolve(dir, path), root = resolve(dir) + sep;
  if (!p.startsWith(root) || !p.endsWith(".lock") || basename(p) === FETCH_LOCK) return false;
  try {
    if (now - statSync(p).mtimeMs <= LEFTOVER_MS) return false;
    unlinkSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Removes what an interrupted fetch left in the clone: its temporary pack files and the .keep file that holds its pack
 * back from repacking. Run under the clone's fetch lock, so no fetch of ours is writing them.
 */
export function sweepInterruptedFetch(dir: string, now = Date.now()): void {
  const packs = join(dir, "objects", "pack");
  let names: string[];
  try {
    names = readdirSync(packs);
  } catch {
    return;
  }
  for (const n of names) {
    const p = join(packs, n);
    try {
      if (now - statSync(p).mtimeMs <= LEFTOVER_MS) continue;
      if (/^tmp_(pack|idx|rev)_/.test(n) || (n.endsWith(".keep") && readFileSync(p, "utf8").startsWith("fetch-pack"))) unlinkSync(p);
    } catch {
      // gone already
    }
  }
}
