// Conflicts inside a car: a PR that does not merge onto the tip of the clean layers asks the core for a conflict resolution onto that
// tip (`needs-resolution {base}`), and the resolved PR joins the last car of a later build, after its clean PRs (build.ts).
import type { Db } from "../../db/index.ts";
import { carFixesOf, resolutionsAt, type CarFix } from "../../data/landing/index.ts";
import type { BatchGit } from "../batch-git.ts";
import type { MergeEvent } from "./events.ts";
import type { BuiltCar, CarFixLookup, ResolutionLookup } from "./types.ts";

/**
 * AutoCraft's stored resolutions of the repo (resolutions, keyed by number, head and base), as the car builder reads them: the
 * newest made onto `base` itself, else the newest made onto an ancestor of `base` (a car built on more PRs than when it was
 * resolved merges the same resolution on top of them). A resolution commit the cache lost is fetched from AutoCraft's branch that
 * holds it; one that is gone from there, or could not be fetched, is passed over.
 */
export function resolutionLookup(db: Db, repo: string, git: BatchGit): ResolutionLookup {
  return async (number, head, base) => {
    const all = await resolutionsAt(db, { repo, number }, head);
    const onto = all.filter((r) => r.base === base);
    for (const r of all) if (r.base !== base && (await git.git(["merge-base", "--is-ancestor", r.base, base])).code === 0) onto.push(r);
    for (const r of onto) if (await git.keptCommit(r.commit, r.remote, r.branch) === "kept") return r.commit;
    return null;
  };
}

/**
 * The repo's car CI fixes (car_fixes, keyed by number, head and base), as the car builder reads them for every PR it merges: the
 * newest made onto `base` itself, else the newest made onto an ancestor of `base` (the PRs ahead of it in the car are the ones the
 * fix was made with, and maybe more). The repo's fixes are read once per lookup; a fix commit the cache lost is fetched from
 * AutoCraft's branch that holds it, and one that is gone from there is passed over.
 */
export function carFixLookup(db: Db, repo: string, git: BatchGit): CarFixLookup {
  let all: Promise<CarFix[]> | null = null;
  return async (number, head, base) => {
    const mine = (await (all ??= carFixesOf(db, repo))).filter((f) => f.number === number && f.head === head);
    if (!mine.length) return null;
    const onto = mine.filter((f) => f.base === base);
    for (const f of mine) if (f.base !== base && (await git.git(["merge-base", "--is-ancestor", f.base, base])).code === 0) onto.push(f);
    for (const f of onto) if (await git.keptCommit(f.commit, f.remote ?? undefined, f.branch ?? undefined) === "kept") return { id: f.id, commit: f.commit };
    return null;
  };
}

/** One `needs-resolution` event per PR the build left out for want of a resolution. */
export function resolutionEvents(repo: string, built: Pick<BuiltCar, "unresolved">): Extract<MergeEvent, { kind: "needs-resolution" }>[] {
  return built.unresolved.map((u) => ({ kind: "needs-resolution", item: { repo, number: u.number }, head: u.head, base: u.base }));
}
