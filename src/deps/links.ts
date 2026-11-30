// Item-to-item relations the mirror finds (design 2.6): a PR whose head pins a tracked repo to a commit or branch of one of
// that repo's PRs (its manifests, read from GitHub once per head by the sync, syncPrDeps), or whose text says it depends on a
// PR of another tracked repo. Links are found again when the mirror sees a PR's text change or a new head read, an upstream PR
// gain a commit an open PR pins, or a linked PR close; each change sends `links-changed` to the items on both ends, so the
// reducer only reads what is stored. A manifest link is made only to an open PR, and kept while the head still pins that
// commit or branch, whatever the other PR's state since: next() repins it once that PR merged, or asks once it closed.
import type { Db } from "../db/index.ts";
import { failPrDeps, findCycle, loadLinks, loadPrDeps, loadRepoDeps, loadWaitGraph, openPrsNaming, openPrsWithGoal, prsOnOwnBranch, prsPinning, prsTouching, prsWithCommit, replaceLinks, savePrDeps, type LinkSource } from "../data/deps/index.ts";
import { freshConfig, loadTrackedRepos, setting, SETTINGS, writeSetting } from "../data/control/index.ts";
import { loadItemRows } from "../data/item/index.ts";
import { loadItems, loadLatestMainHeads } from "../data/mirror/index.ts";
import { itemId, type ItemEvent, type ItemKey } from "../item/contract.ts";
import { emit } from "../item/events.ts";
import { depFiles, lockField } from "../build/mirror-sources.ts";
import { perAlias } from "../github/aliased.ts";
import type { Querier } from "../mirror.ts";
import { DEPS_GIVE_UP_FAILS, depsReadDue, MANIFEST_NAMES, readsDeps, slugsOf } from "./policy.ts";
import { readDeps, trackedPins, type DepPin } from "./reader.ts";
import { bodyRefs, namesDependency, NEEDS } from "./text.ts";

export { bodyRefs, namesDependency, ownText } from "./text.ts";

const SHA = /^[0-9a-f]{40}$/;
const keyOf = (k: ItemKey): string => `${k.repo}#${k.number}`;

/** A manifest link: the PR `on` that the commit or branch `pin` names. */
export type PinLink = { on: ItemKey; pin: string };

/**
 * The PRs of tracked repos a head's pins name. A `rev` (or the commit the lockfile resolved) names a PR whose head it is or that
 * holds it among its current commits, never a commit of the upstream's default branch head; a `branch` of the upstream repo
 * itself names that branch's PR only while the PR's head is the commit the lockfile locked. A pin names a PR already linked to
 * it (`kept`) in any state, else the first open one: its head first, then the oldest, which the others were cut from.
 * `mainHead`: the upstream's default branch head in the mirror.
 */
export async function pinnedPrs(db: Db, self: string, byUpstream: ReadonlyMap<string, DepPin[]>, kept: readonly PinLink[] = [], mainHead: (repo: string) => string | null = () => null): Promise<PinLink[]> {
  const out = new Map<string, PinLink>();
  const slugs = await slugsOf(byUpstream.keys());
  for (const [upstream, pins] of byUpstream) {
    if (upstream === self) continue;
    for (const p of pins) {
      let found: { number: number; state: string }[] = [];
      let pin = "";
      if (p.how === "rev") {
        pin = (p.commit ?? p.ref ?? "").toLowerCase();
        if (!SHA.test(pin) || pin === mainHead(upstream)?.toLowerCase()) continue;
        found = await prsWithCommit(db, upstream, pin);
      } else if (p.how === "branch" && p.ref && p.commit && slugs.has(upstream)) {
        pin = p.ref;
        const locked = p.commit.toLowerCase();
        found = (await prsOnOwnBranch(db, upstream, p.ref, slugs.get(upstream)!)).filter((x) => x.headOid?.toLowerCase() === locked);
      }
      const was = found.find((x) => kept.some((k) => k.on.repo === upstream && k.on.number === x.number && k.pin === pin));
      // A linked PR closed without a merge gives way to another that holds the same pin, open first, then merged.
      const instead = was?.state === "CLOSED" ? found.find((x) => x.state === "OPEN") ?? found.find((x) => x.state === "MERGED") : undefined;
      const pick = instead ?? was ?? found.find((x) => x.state === "OPEN");
      if (pick) out.set(`${upstream}#${pick.number}`, { on: { repo: upstream, number: pick.number }, pin });
    }
  }
  return [...out.values()];
}

/**
 * Whether each PR's head manifests are read (readsDeps): its repo's default branch depends on a tracked repo, or, with goal
 * merge, it changes a manifest. `goals` by `<repo>#<n>`. 3 statements at most.
 */
async function readsHeads(db: Db, items: readonly { item: ItemKey; goal: string | null }[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (!items.length) return out;
  const repos = [...new Set(items.map((x) => x.item.repo))];
  const [deps, slugs] = await Promise.all([loadRepoDeps(db, { repos }), slugsOf(repos)]);
  const depRepos = new Set(deps.map((d) => d.repo));
  const changing = items.filter((x) => !depRepos.has(x.item.repo) && x.goal === "merge").map((x) => x.item);
  const touching = await prsTouching(db, changing, MANIFEST_NAMES);
  for (const x of items) {
    const changes = !depRepos.has(x.item.repo) && x.goal === "merge" && touching.has(keyOf(x.item));
    if (readsDeps(x.item.repo, depRepos.has(x.item.repo), slugs, changes)) out.add(keyOf(x.item));
  }
  return out;
}

/**
 * Finds an open PR's links again from what is stored: its head's pins (the stored read of the current head) and its text's
 * references. A manifest link of an older head stays until this head is read: the pins it found may still hold. A person's
 * `ignore` is not applied here; readers leave out what the item row ignores (linkIgnored). Returns the items whose links to
 * it were added or removed. No GitHub read.
 */
export async function computeLinks(db: Db, item: ItemKey, at: string): Promise<ItemKey[]> {
  const it = (await loadItems(db, [item], "text")).get(keyOf(item));
  if (!it || it.kind !== "pr" || it.state !== "OPEN" || !it.head_oid) return [];
  const head = it.head_oid;
  const body = it.body ?? "";
  const [stored, rows, had] = await db.together(() => Promise.all([loadPrDeps(db, [item]), loadItemRows(db, [item]), loadLinks(db, [item])]));
  const reads = (await readsHeads(db, [{ item, goal: rows.get(keyOf(item))?.goal ?? null }])).has(keyOf(item));
  const read = stored.get(keyOf(item));
  const current = read?.head === head ? read.pins : [];
  // Most PRs pin nothing and name nothing: the tracked repos are read only for one that does.
  const tracked = current.length || NEEDS.test(body) ? [...(await loadTrackedRepos(db)).keys()] : [];
  const kept = (had.from.get(keyOf(item)) ?? []).flatMap((l) => (l.source === "manifest" && l.pin ? [{ on: l.on, pin: l.pin }] : []));
  const slugs = current.length ? await slugsOf(tracked) : new Map<string, string>();
  const byUpstream = trackedPins(current, tracked, (n) => slugs.get(n) ?? null);
  const mains = byUpstream.size ? await loadLatestMainHeads(db, [...byUpstream.keys()]) : new Map();
  const pinned = await pinnedPrs(db, item.repo, byUpstream, kept, (r) => mains.get(r)?.head_sha ?? null);
  // Only PRs: an issue or an unknown item it names is not something a merge can wait on.
  const named = bodyRefs(body, item.repo, tracked);
  const kinds = named.length ? await loadItems(db, named, "ref") : new Map<string, { kind: string }>();
  const links: { on: ItemKey; source: Exclude<LinkSource, "command">; head: string | null; pin: string | null }[] = [
    ...pinned.map((p) => ({ on: p.on, source: "manifest" as const, head, pin: p.pin })),
    ...named.filter((k) => kinds.get(keyOf(k))?.kind === "pr").map((on) => ({ on, source: "body" as const, head: null, pin: null })),
  ];
  const sources: Exclude<LinkSource, "command">[] = read?.head === head || !reads ? ["manifest", "body"] : ["body"];
  return await replaceLinks(db, item, sources, links.filter((l) => sources.includes(l.source)), at);
}

/**
 * Sends `links-changed` from `from` to itself and to `others` (the items whose links to it changed), and, when its links
 * changed, to every item of a cycle of waits through it, so the one the cycle asks on hears it. `why` makes the event's key.
 */
export async function tellLinks(db: Db, from: ItemKey, others: readonly ItemKey[], at: string, why: string): Promise<void> {
  const to = new Map<string, ItemKey>([[keyOf(from), from], ...others.map((k) => [keyOf(k), k] as const)]);
  if (others.length) for (const k of findCycle(await loadWaitGraph(db), from) ?? []) to.set(keyOf(k), k);
  await emit(db, ...[...to.values()].map((item): ItemEvent => ({ item, at, key: `links:${itemId(from)}:${why}`, kind: "links-changed", from })));
}

/** Finds the links of `items` again and tells the items they changed for (computeLinks, tellLinks). */
export async function relink(db: Db, items: readonly ItemKey[], at: string, why: string): Promise<void> {
  for (const k of new Map(items.map((x) => [keyOf(x), x])).values()) {
    const changed = await computeLinks(db, k, at);
    if (changed.length) await tellLinks(db, k, changed, at, why);
  }
}

/**
 * The mirror saw these commits in PRs of these repos (a new head, an activity read of a PR's commits): the open PRs whose head
 * pins one of them find their links again, since a commit that named no open PR may name one now.
 */
export async function relinkPinners(db: Db, commits: readonly { repo: string; oid: string }[], at: string): Promise<void> {
  if (!commits.length) return;
  const pinners = await prsPinning(db, [...new Set(commits.map((c) => c.repo))], [...new Set(commits.map((c) => c.oid))]);
  await relink(db, pinners, at, `commits:${at}`);
}

/**
 * The mirror sees these PRs for the first time: the open PRs whose text names one of them (as `name#n`, `owner/name#n` or its
 * link) find their links again, since a text link is made only to a PR the mirror has.
 */
export async function relinkNamers(db: Db, seen: readonly ItemKey[], at: string): Promise<void> {
  if (!seen.length) return;
  const forms = seen.flatMap((k) => [`${k.repo}#${k.number}`, `/${k.repo}/pull/${k.number}`].map((f) => f.toLowerCase()));
  const namers = (await openPrsNaming(db)).filter((x) => namesDependency(x.body) && forms.some((f) => {
    const body = x.body.toLowerCase();
    for (let i = body.indexOf(f); i >= 0; i = body.indexOf(f, i + 1)) if (!/\d/.test(body[i + f.length] ?? "")) return true;
    return false;
  }));
  await relink(db, namers.map((x) => x.item), at, `named:${at}`);
}

/** These PRs closed without a merge: the items with a manifest link to one find theirs again, which may move to another PR. */
export async function relinkDependants(db: Db, closed: readonly ItemKey[], at: string): Promise<void> {
  if (!closed.length) return;
  const { to } = await loadLinks(db, closed);
  const dependants = [...to.values()].flat().filter((l) => l.source === "manifest").map((l) => l.item);
  await relink(db, dependants, at, `closed:${at}`);
}

/**
 * The open PR heads with a goal whose manifests are read now (readsDeps): not read yet, and no failed read's backoff runs.
 * DEPS_PER_PASS at most, by repo and number.
 */
export async function headsDue(db: Db, nowMs: number): Promise<{ item: ItemKey; head: string }[]> {
  const open = await openPrsWithGoal(db);
  const reads = await readsHeads(db, open.map((x) => ({ item: x.item, goal: x.goal })));
  const candidates = open.filter((x) => reads.has(keyOf(x.item)));
  const stored = await loadPrDeps(db, candidates.map((x) => x.item));
  return candidates.filter((x) => depsReadDue(stored.get(keyOf(x.item)), x.head, nowMs)).slice(0, DEPS_PER_PASS).map((x) => ({ item: x.item, head: x.head }));
}

/** Set once the open PRs' text links were found by the mirror (findTextLinksOnce). */
const TEXT_LINKS_FOUND = "text_links_found";

/**
 * Once per database: the links of every open PR whose text says it depends on something, found from what is stored. Until the
 * mirror found links, only PRs with a goal had them; from here on a PR's text links follow its text as the mirror sees it.
 */
async function findTextLinksOnce(db: Db, at: string): Promise<void> {
  if (await setting(db, TEXT_LINKS_FOUND)) return;
  const open = await openPrsNaming(db);
  await relink(db, open.filter((x) => NEEDS.test(x.body)).map((x) => x.item), at, `text:${at}`);
  await writeSetting(db, TEXT_LINKS_FOUND, at);
}

/** Heads read per sync pass; a backlog drains over several passes. */
export const DEPS_PER_PASS = 50;
/** Heads per query: each answer holds a Cargo.lock, which can be several hundred KB. */
const HEADS_PER_QUERY = 10;

/**
 * Reads the dependency manifests of the open PRs with a goal whose head is not read yet (readsDeps), and of those whose last
 * read failed once the infra retry series says so; stores each read or failure, finds the PR's links again and sends
 * `links-changed`: a read lets the PR's merge go on with its pins known, and a failure that ends the series lets it go on
 * without them. Returns how many heads it read. Nothing while the core is off.
 */
export async function syncPrDeps(db: Db, client: Querier, now: Date = new Date()): Promise<number> {
  if (!(await freshConfig(db, [SETTINGS.coreV2.name])).coreV2) return 0;
  const at = now.toISOString();
  await findTextLinksOnce(db, at);
  const due = await headsDue(db, now.getTime());
  const slugs = await slugsOf(due.map((x) => x.item.repo));
  const field = (x: { item: ItemKey; head: string }) => { const [o, n] = slugs.get(x.item.repo)!.split("/") as [string, string]; return lockField(o, n, x.head); };
  const limited = (e: unknown): boolean => /rate limit/i.test(String((e as Error)?.message ?? e));
  let read = 0;
  for (let i = 0; i < due.length; i += HEADS_PER_QUERY) {
    const chunk = due.slice(i, i + HEADS_PER_QUERY);
    let files: (Map<string, string> | null)[] = [];
    try {
      files = (await perAlias(client, chunk.map(field))).map(depFiles);
    } catch (e) {
      // The rate limit applies to every read: the next pass starts again. Any other failure is tried head by head, so one
      // head GitHub cannot answer does not count against the others.
      if (limited(e)) break;
      let stop = false;
      for (const x of chunk) {
        try { files.push(depFiles((await perAlias(client, [field(x)]))[0]!)); } catch (one) {
          if (limited(one)) { stop = true; break; }
          files.push(null);
        }
      }
      if (stop) break;
    }
    for (const [j, x] of chunk.entries()) {
      read++;
      const f = files[j];
      // The read, the links it finds and the events that tell the items commit together: the events go through the inbox.
      await db.write(async () => {
        if (f) {
          const r = readDeps(f);
          await savePrDeps(db, x.item, { head: x.head, ecosystems: r.ecosystems, pins: r.pins, readAt: at });
          const changed = await computeLinks(db, x.item, at);
          await tellLinks(db, x.item, changed, at, `read:${x.head}`);
        } else {
          const fail = await failPrDeps(db, x.item, x.head, "GitHub did not return the dependency manifests", at);
          if (fail.count === DEPS_GIVE_UP_FAILS) await tellLinks(db, x.item, [], at, `gave-up:${x.head}`);
        }
      });
    }
  }
  return read;
}
