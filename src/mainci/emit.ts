// The item core's `main-ci` event (design 4.4): once per default-branch head that settles red (with its failing tests, as
// main_ci_failures stores them) or green, after the poll stored it. Its re-check opens the repo's red-main PR, or closes it, and
// re-plans the items that wait for the default branch (ci `main:<repo>`). A new head whose CI has not ended sends `main-moved`
// first, which re-plans those items too: a PR red only with an older head's failures goes on without waiting for that CI.
import type { Db } from "../db/index.ts";
import { freshConfig, SETTINGS } from "../data/control/index.ts";
import { loadMainFailures } from "../data/merge/index.ts";
import { loadLatestMainHeads } from "../data/mirror/index.ts";
import { emit } from "../item/events.ts";
import { failuresOf } from "../item/facts.ts";
import { refs, type FailingTest } from "../item/contract.ts";
import { ghExec, type Gh } from "../github/gh.ts";
import { settledMainHeads } from "./index.ts";
import { recordMainFailures, UNREAD_BOUND_MS } from "./no-new.ts";

/** The head and colour each repo's event was last sent for in this process; a restart sends each once more (the re-check is idempotent). */
const sent = new Map<string, string>();
/** The head each repo's `main-moved` was last sent for in this process, likewise. */
const moved = new Map<string, string>();
/** When this process first found a red head's logs unread, by `repo@sha`. */
const unreadSince = new Map<string, number>();

/**
 * Sends `main-ci` for each repo whose settled head (or its colour) differs from the one last sent. A red head's failing tests
 * are read first (recordMainFailures); while its logs cannot be read the event waits for the next poll, and past
 * UNREAD_BOUND_MS it goes with no tests named. Sends `main-moved` for each repo whose latest head (the one the item facts
 * compare with) differs from the one last sent and has not settled. Returns how many events were sent.
 */
export async function emitMainCi(db: Db, o: { gh?: Gh; nowMs?: number } = {}): Promise<number> {
  if (!(await freshConfig(db, [SETTINGS.coreV2.name])).coreV2) return 0;
  const nowMs = o.nowMs ?? Date.now();
  const at = new Date(nowMs).toISOString();
  let n = 0;
  const settled = await settledMainHeads(db, nowMs);
  for (const [repo, latest] of await loadLatestMainHeads(db)) {
    const sha = latest.head_sha;
    if (moved.get(repo) === sha) continue;
    moved.set(repo, sha);
    if (settled.get(repo)?.sha === sha) continue;
    await emit(db, { kind: "main-moved", repo, head: sha, at, keys: [{ kind: "ci", ref: refs.main(repo) }] });
    n++;
  }
  for (const [repo, head] of settled) {
    const mark = `${head.sha}:${head.red ? "red" : "green"}`;
    if (sent.get(repo) === mark) {
      // The failing set of a red head sent before all its checks ended: checks that failed since are read into it.
      if (head.red && (await loadMainFailures(db, repo, head.sha))?.state === "read") await recordMainFailures(db, o.gh ?? ghExec, repo, head.sha, new Date(nowMs));
      continue;
    }
    let failing: FailingTest[] = [];
    if (head.red) {
      let stored = await loadMainFailures(db, repo, head.sha);
      if (stored?.state !== "read" && stored?.state !== "gone") {
        await recordMainFailures(db, o.gh ?? ghExec, repo, head.sha, new Date(nowMs));
        stored = await loadMainFailures(db, repo, head.sha);
      }
      const key = `${repo}@${head.sha}`;
      if (stored?.state === "read") failing = failuresOf(stored.keys);
      else if (stored?.state !== "gone") {
        const since = unreadSince.get(key) ?? unreadSince.set(key, nowMs).get(key)!;
        if (nowMs - since < UNREAD_BOUND_MS) continue;
      }
      unreadSince.delete(key);
    }
    await emit(db, { kind: "main-ci", repo, head: head.sha, red: head.red, failing, at, keys: [{ kind: "ci", ref: refs.main(repo) }] });
    sent.set(repo, mark);
    n++;
  }
  return n;
}
