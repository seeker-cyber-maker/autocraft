// Builds cars in the bare cache: one merge commit per PR with the PR head as second parent, so contributors' commits reach the
// default branch unchanged. Fixed commit dates make a rebuild of the same base and heads the same commit, so its CI run is reused.
//
// A layered batch is built bottom up, each layer a car on the tip of the one below. A PR that does not merge cleanly where its layer
// puts it moves to the end of the last car, after every clean PR: there it merges with AutoCraft's conflict resolution onto the tip
// of the clean layers (`resolved`), or, with none, it is left out and needs one made onto that tip (`unresolved`).
import { ownerOf } from "../../owners.ts";
import type { BatchGit } from "../batch-git.ts";
import type { BuiltCar, ResolutionLookup } from "./types.ts";

export type BuildPr = { number: number; head: string; title?: string };

export type BuildInput = {
  repo: string;
  /** The commit the car is built on: the tip of the car below, or the default branch. */
  base: string;
  /** In build order; a PR that conflicts onto the commits before it and has no resolution at that base is left out (`unresolved`). */
  prs: readonly BuildPr[];
  /** The committer of the merge commits, and the author of those of PRs with no entry in `authors`. */
  who: { name: string; email: string };
  /**
   * By PR number: who put it in the merge queue at `head` (queueAuthors), the author of its merge commit, with `who` as its co-author.
   * A PR built at another head was not queued by them there, and its merge commit is `who`'s alone.
   */
  authors?: ReadonlyMap<number, { head: string; name: string; email: string }>;
  resolution: ResolutionLookup;
};

/**
 * A PR left out of this build that needs no new resolution: it (or its resolution) merges onto the tip of the clean layers but
 * conflicts with a resolved PR ahead of it, or its head is not in the cache. It stays in the queue for the next car.
 */
export type LaterPr = { number: number; head: string; why: string };

/** One car of a layered batch: `base` is the tip of the car below it, or the batch's base for the bottom car. */
export type BurstCar = Omit<BuiltCar, "unresolved"> & { base: string };

export type BuiltBurst = {
  /** Bottom first, each with at least one PR; a layer none of whose PRs merged builds no car. */
  cars: BurstCar[];
  /** PRs that conflict onto the tip of the clean layers (`base`) with no resolution there. */
  unresolved: BuiltCar["unresolved"];
  later: LaterPr[];
};

export type BurstInput = Omit<BuildInput, "prs"> & {
  /** Bottom first, each in build order (src/merge/train/order.ts). */
  layers: readonly (readonly BuildPr[])[];
};

/** One car on `input.base`: a layered batch of one layer. */
export async function buildCar(git: BatchGit, input: BuildInput): Promise<BuiltCar & { later: LaterPr[] }> {
  const b = await buildBurst(git, { ...input, layers: [input.prs] });
  const car = b.cars[0];
  return { tip: car?.tip ?? input.base, merged: car?.merged ?? [], unresolved: b.unresolved, later: b.later };
}

/** Builds the cars of a layered batch on `input.base`. Writes nothing but the cache. */
export async function buildBurst(git: BatchGit, input: BurstInput): Promise<BuiltBurst> {
  if (!await git.hasCommit(input.base)) throw new Error(`the car base ${short(input.base)} is not in the cache`);
  const cars: BurstCar[] = [];
  const later: LaterPr[] = [];
  const unresolved: BuiltCar["unresolved"] = [];
  /** PRs that did not merge cleanly where their layer put them. */
  const deferred: BuildPr[] = [];
  let cur = input.base;

  const take = async (into: BurstCar["merged"], pr: BuildPr, tree: string, via: string | null): Promise<void> => {
    const queued = input.authors?.get(pr.number);
    const author = queued?.head === pr.head ? { name: queued.name, email: queued.email } : undefined;
    const coAuthor = author && author.email !== input.who.email ? `\nCo-authored-by: ${input.who.name} <${input.who.email}>\n` : "";
    const message = `Merge pull request #${pr.number}\n${via ? `\nWith AutoCraft's conflict resolution ${short(via)}.\n` : ""}${coAuthor}`;
    const parents = [cur, pr.head];
    cur = await git.mergeCommit(tree, parents, message, input.who, await git.fixedDate(parents), author);
    into.push({ number: pr.number, head: pr.head, commit: cur, resolved: via !== null });
  };

  for (const [i, layer] of input.layers.entries()) {
    const base = cur;
    const merged: BurstCar["merged"] = [];
    for (const pr of layer) {
      const missing = await headMissing(git, input.repo, pr.head);
      if (missing) { later.push({ number: pr.number, head: pr.head, why: missing }); continue; }
      const tree = await git.mergeTree(cur, pr.head);
      if (tree) await take(merged, pr, tree, null);
      else deferred.push(pr);
    }
    if (i === input.layers.length - 1) {
      const clean = cur;
      for (const pr of deferred) {
        const tree = await git.mergeTree(cur, pr.head);
        if (tree) { await take(merged, pr, tree, null); continue; }
        const via = await input.resolution(pr.number, pr.head, cur);
        const resolved = via ? await git.mergeTree(cur, via) : null;
        if (via && resolved) { await take(merged, pr, resolved, via); continue; }
        // Only a conflict with the tip of the clean layers itself needs a new resolution. A PR, or a resolution, that merges onto it
        // conflicts only with the resolved PRs ahead of it here, and goes into the next car, built on them.
        const ontoClean = cur !== clean && (!!await git.mergeTree(clean, pr.head) || (!!via && !!await git.mergeTree(clean, via)));
        if (ontoClean) later.push({ number: pr.number, head: pr.head, why: "conflicts with the resolved pull requests ahead of it in the car" });
        else unresolved.push({ number: pr.number, head: pr.head, base: clean });
      }
    }
    if (merged.length) cars.push({ base, tip: cur, merged });
  }
  return { cars, unresolved, later };
}

/** Why `head` cannot be built (not in the cache and not fetched), or null when it is there. */
async function headMissing(git: BatchGit, repo: string, head: string): Promise<string | null> {
  if (await git.hasCommit(head)) return null;
  try {
    if (await git.fetchCommit(ownerOf(repo), repo, head)) return null;
  } catch (e) {
    return `its head ${short(head)} could not be fetched: ${String((e as Error).message ?? e).split("\n")[0]}`;
  }
  return `its head ${short(head)} is not on GitHub any more`;
}

const short = (sha: string): string => sha.slice(0, 8);
