// A default branch head the train did not put there invalidates every car built on the old one: cancel the runs, close the
// integration PRs and rebuild the whole train on the new head as one layered batch, started at once. `rebuildFrom` is that rebuild
// from any car of the stack upward (land.ts uses it when a member left the queue).
import { ACTIVE_BATCH } from "../../data/merge/types.ts";
import { openBurst, saveMainMark, updateCars } from "../../data/merge/index.ts";
import { branchOf } from "../../github/fork.ts";
import { pipelineActor } from "../../github/pipeline-account.ts";
import { ownerOf } from "../../owners.ts";
import { queueAuthors } from "./authors.ts";
import { buildCar, fixesOf, REPIN_BELOW } from "./build.ts";
import { repinEnvFor, repinHook } from "./repin.ts";
import { carFixLookup, resolutionEvents, resolutionLookup } from "./resolve.ts";
import type { Car, CarMember, MainMark, NewCar, PassCtx, Train } from "./types.ts";

const short = (sha: string): string => sha.slice(0, 7);

/** The cars the train built, bottom first. Cars from before the train (no burst) are left to the pass, which supersedes them. */
export const stackOf = (train: Train): Car[] => train.cars.filter((c) => c.burstId !== null);

/**
 * Whether `mainHead` is an outside push: not the head the train accepted, and not the tip of one of its own cars (a landing whose
 * mark was not written yet; land.ts `landedAlready` records it). On first sight of the repo the head is recorded as accepted and is
 * no outside push.
 */
export async function isOutsidePush(ctx: PassCtx, train: Train, mainHead: string): Promise<boolean> {
  if (!train.main) {
    if (!ctx.dryRun) await saveMainMark(ctx.db, ctx.repo, { sha: mainHead, by: "outside", at: ctx.now.toISOString() });
    return false;
  }
  if (mainHead === train.main.sha) return false;
  return !stackOf(train).some((c) => c.tip === mainHead);
}

/**
 * Whether the train's cars stand on a head that is not the default branch's: the bottom car is not built on `mainHead`, and
 * `mainHead` is no car tip (a landing not recorded yet). The pass handles it as an outside push, whatever the mark says: a pass that
 * stopped between the mark and the rebuild, or a mark written by first sight, leaves such a train.
 */
export function stranded(train: Train, mainHead: string): boolean {
  const stack = stackOf(train);
  return stack.length > 0 && stack[0]!.base !== mainHead && !stack.some((c) => c.tip === mainHead);
}

/**
 * Invalidates and rebuilds the train on `mainHead`, then records the head as accepted (by `outside`): a stop or failure before the
 * rebuild leaves the old mark, so the next pass sees the outside push again. Returns the train after (unchanged when the head could
 * not be fetched).
 */
export async function handleOutside(ctx: PassCtx, train: Train, mainHead: string, o: RebuildOptions = {}): Promise<Train> {
  const reason = `the default branch moved to ${short(mainHead)} outside the merge queue; rebuilt on it`;
  ctx.log(`merge ${ctx.repo}: ${reason}`);
  if (ctx.dryRun) {
    for (const c of stackOf(train)) {
      for (const m of c.members) await ctx.emit({ kind: "dry-run", item: { repo: ctx.repo, number: m.number }, head: m.head, would: `leave car ${c.id} and be rebuilt on ${short(mainHead)}` });
    }
    return train;
  }
  const mark: MainMark = { sha: mainHead, by: "outside", at: ctx.now.toISOString() };
  if (stackOf(train).length) {
    // The new head must be in the cache before cars are built on it.
    try {
      if (!o.build) await ctx.git.fetchMain(ownerOf(ctx.repo), ctx.repo, await branchOf(ctx.db, ctx.repo));
    } catch (e) {
      ctx.log(`merge ${ctx.repo}: the default branch could not be fetched: ${String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 160)}; the next pass rebuilds`);
      return train;
    }
    train = await rebuildFrom(ctx, { ...train, main: mark }, 0, mainHead, reason, o);
  }
  await saveMainMark(ctx.db, ctx.repo, mark);
  return { ...train, main: mark };
}

export type RebuildOptions = {
  /** PRs that leave the train instead of being rebuilt. */
  drop?: ReadonlySet<number>;
  /** Replaces the car builder (tests, the simulator). */
  build?: typeof buildCar;
  /** The author and committer of the merge commits; the pipeline's actor when absent. */
  who?: { name: string; email: string };
  /** The rebuild is the one rebuild of a car no check reported on (ci.ts silentCar): the rebuilt cars carry `silentRebuilt`. */
  silent?: boolean;
};

/**
 * Ends the stack's cars from index `from` up (their integration PRs closed with `reason`, which cancels their runs, and the rows
 * superseded) and rebuilds their PRs that are still queued at the same head on `base`, one layer per old car, as one layered batch
 * whose CI starts at once. A PR in `o.drop`, or no longer queued at its car head, leaves (`left-car`); a PR that conflicts onto its
 * new base with no resolution there asks for one (`needs-resolution`). Returns the train after.
 */
export async function rebuildFrom(ctx: PassCtx, train: Train, from: number, base: string, reason: string, o: RebuildOptions = {}): Promise<Train> {
  const stack = stackOf(train);
  const old = stack.slice(from);
  const kept = stack.slice(0, from);
  const others = train.cars.filter((c) => c.burstId === null);
  if (!old.length) return train;
  const repo = ctx.repo;
  const at = ctx.now.toISOString();
  for (const c of old) {
    try {
      if (c.pr) await ctx.ci.close(c, reason);
      else await ctx.ci.cancel(c);
    } catch (e) {
      ctx.log(`  ${c.branch}: could not close its PR: ${String((e as Error).message ?? e).slice(0, 160)}; the sweep closes it`);
    }
  }
  await updateCars(ctx.db, ctx.repo, old.map((c) => ({ id: c.id, at, set: { state: "superseded", summary: reason.slice(0, 400) }, onlyIf: ACTIVE_BATCH })));

  const queued = new Map(ctx.queue.map((w) => [w.item.number, w]));
  const layers: { parent: Car; members: CarMember[] }[] = [];
  for (const c of old) {
    const members: CarMember[] = [];
    for (const m of c.members) {
      if (!o.drop?.has(m.number) && queued.get(m.number)?.head === m.head) { members.push(m); continue; }
      await ctx.emit({ kind: "left-car", item: { repo, number: m.number }, car: c.id, reason: o.drop?.has(m.number) ? reason : "it left the merge queue" });
    }
    if (members.length) layers.push({ parent: c, members });
  }
  if (!layers.length) return { ...train, cars: [...kept, ...others] };

  const build = o.build ?? buildCar;
  const who = o.who ?? await pipelineActor(ctx.db, repo, ctx.deps.exec, ctx.deps.bot);
  const resolution = resolutionLookup(ctx.db, repo, ctx.git);
  const fix = carFixLookup(ctx.db, repo, ctx.git);
  const authors = await queueAuthors(ctx.db, ctx.queue);
  const below = kept.length ? kept[kept.length - 1]! : null;
  const root = kept.length ? kept[0]!.root : base;
  const repin = o.build ? undefined : repinHook(await repinEnvFor(ctx, root, who));
  const cars: NewCar[] = [];
  let tip = base;
  for (const [i, l] of layers.entries()) {
    const built = await build(ctx.git, { repo, base: tip, prs: l.members.map((m) => ({ number: m.number, head: m.head })), who, authors, resolution, fix, ...(repin ? { repin } : {}) });
    for (const e of resolutionEvents(repo, built)) await ctx.emit(e);
    // A PR the builder put off (it conflicts with a resolved PR ahead of it, or its head is not in the cache) leaves the car and
    // waits in the queue for the next one.
    for (const x of built.later) await ctx.emit({ kind: "left-car", item: { repo, number: x.number }, car: l.parent.id, reason: x.why });
    if (!built.merged.length) continue;
    cars.push({
      repo, base: tip, tip: built.tip, below: below?.id ?? null, root, parentId: l.parent.id, state: "checking", ...(o.silent ? { silentRebuilt: true } : {}),
      ...(built.held ? { summary: built.held } : {}),
      members: built.merged.map((m) => ({ number: m.number, head: m.head, resolved: m.resolved })), carFixes: fixesOf(built.merged),
    });
    tip = built.tip;
    if (built.held) {
      // The layers above would be built on a tip the repin replaces: their PRs wait for the next car.
      for (const up of layers.slice(i + 1)) for (const m of up.members) await ctx.emit({ kind: "left-car", item: { repo, number: m.number }, car: up.parent.id, reason: REPIN_BELOW });
      break;
    }
  }
  const opened = await openBurst(ctx.db, cars, at, `train:${repo}:${at}`);
  const live = [...kept, ...opened].map((c) => c.id);
  for (const c of opened) await ctx.git.keepCar(c.id, c.tip, live);
  const heldTips = new Set(cars.filter((c) => c.summary).map((c) => c.tip));
  const all = [...kept, ...await startCars(ctx, opened.filter((c) => !heldTips.has(c.tip))), ...opened.filter((c) => heldTips.has(c.tip))];
  for (const [i, c] of all.entries()) {
    if (i < kept.length) continue;
    for (const m of c.members) {
      await ctx.emit({ kind: "joined-car", item: { repo, number: m.number }, head: m.head, car: c.id, place: { in: "car", car: c.id, index: i + 1, of: all.length, minutesLeft: null } });
    }
  }
  ctx.log(`merge ${repo}: rebuilt ${opened.length} car${opened.length === 1 ? "" : "s"} on ${short(base)}`);
  return { ...train, cars: [...all, ...others] };
}

/** Starts each car's CI (its branch and integration PR); a car whose start failed stays `checking` with the error as its summary. */
async function startCars(ctx: PassCtx, cars: readonly Car[]): Promise<Car[]> {
  const out: Car[] = [];
  for (const c of cars) {
    const at = ctx.now.toISOString();
    const r = await ctx.ci.start(c);
    if (r.ok) {
      await updateCars(ctx.db, ctx.repo, [{ id: c.id, at, set: { state: "open", pr: r.pr, fork: r.fork, prAt: r.at, summary: null }, onlyIf: ACTIVE_BATCH }]);
      out.push({ ...c, state: "open", pr: r.pr, fork: r.fork, prAt: r.at, summary: null });
    } else {
      const summary = `CI not started: ${r.error}`.slice(0, 400);
      ctx.log(`  ${c.branch}: ${summary}`);
      await updateCars(ctx.db, ctx.repo, [{ id: c.id, at, set: { summary }, onlyIf: ACTIVE_BATCH }]);
      out.push({ ...c, summary });
    }
  }
  return out;
}
