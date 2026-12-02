// A red car at its first failed job, without waiting for the run to end. Only the lowest red car of the stack is worked on in a pass:
// every car above it holds its PRs too, so their failures are read with it.
//
// 1. Only known flakes failed (src/merge/flakes.ts), or the model judges a flake: rerun the failed jobs once on the same commit.
// 2. Culprits named (the blame trace, then one queued model call over the red car and the failed cars above it): eject them, end the
//    red car and every car above it, and rebuild everything behind as one layered batch, PRs approved meanwhile included, started at
//    once.
// 3. No culprit: wait while a car below still runs; else rerun a car of one PR once (then eject it); else split it into K stacked
//    parts, so the first part that fails holds the culprit and the parts below it land.
// 4. A car rebuilt after an ejection that shows the same failure: the ejection was wrong. The PR goes back to the queue and the car
//    is handled as case 3.
//
// Every ejection is a merge_ejections row whose outcome is settled by the rebuilt cars: `held` when the failure left with the PR,
// `wrong` when it stayed. decideFailure is pure; handleFailures reads the facts, decides and carries the verdict out.
import { loadCars, loadEjections, loadPrHeadFailures, loadTrain, openBurst, recordEjections, settleEjections, updateCars, type CarUpdate } from "../../data/merge/index.ts";
import { ACTIVE_BATCH } from "../../data/merge/types.ts";
import { pipelineActor } from "../../github/pipeline-account.ts";
import type { FailingTest } from "../../item/contract.ts";
import { optionalChecks } from "../../optional-checks.ts";
import { readFailure, type CiFailure } from "../../task/ci-logs.ts";
import { flakeConfig, knownFlakesIn, learnFlakes, passedSince } from "../flakes.ts";
import { queueAuthors } from "./authors.ts";
import { buildCar } from "./build.ts";
import { failingOf as storedFailing, UNREPORTED_NOTE } from "./ci.ts";
import { culpritAsk, culpritsOf, modelCulpritCalls, traceCulprits, type CulpritCalls } from "./culprit.ts";
import { rebuildFrom, stackOf, type RebuildOptions } from "./outside.ts";
import { carBaseline, handleRedMain, mainRerunWaits, newFailures, outsideFailures } from "./redmain.ts";
import { resolutionEvents, resolutionLookup } from "./resolve.ts";
import type { Car, CarCiReading, CarMember, Culprit, Ejection, FailureFacts, FailureVerdict, NewCar, Params, PassCtx, Train } from "./types.ts";

/** A PR of a layer to build, at its head. */
export type LayerPr = { number: number; head: string };

/**
 * The parts of a split to build and start at once on `base` (the tip of `below`, or the default branch `root`), one car per layer.
 * `belowCount`: cars in flight under them, for the places.
 */
export type StartInput = {
  below: Car | null;
  belowCount: number;
  base: string;
  root: string;
  layers: LayerPr[][];
  splitOf: number;
  /** One public-safe line: why the cars were built. */
  why: string;
};

/** Builds and starts cars; tests and the simulator may replace it. Returns the cars opened. */
export type StartLayers = (ctx: PassCtx, input: StartInput) => Promise<Car[]>;

export type FailureOptions = {
  /** The model read (default: the queued merge.culprit call); null: never asked. */
  culprit?: CulpritCalls | null;
  /** The failed checks of a car's tip with their log tails, or null when they cannot be read. */
  readLog?: (ctx: PassCtx, car: Car) => Promise<CiFailure | null>;
  start?: StartLayers;
  /** The car builder and merge identity of the rebuild after an ejection (outside.ts rebuildFrom). */
  rebuild?: Omit<RebuildOptions, "drop">;
  /** Every car's reading by id; failureFacts reads the cars below and above from it. */
  readings?: ReadonlyMap<number, CarCiReading>;
  /** A car's new failures against its baseline (default: its tip's failing set against redmain.ts carBaseline). */
  newFailuresOf?: (ctx: PassCtx, train: Train, car: Car) => Promise<FailingTest[] | "unread">;
};

/** How long after a rerun was asked for its runs may still read as ended with the old failure (GitHub has not queued them yet). */
export const RERUN_START_GRACE_MS = 5 * 60_000;

/** What failureFacts finds beyond FailureFacts: the failed cars above the red one with their new failures (empty while unread). */
export type RedFacts = FailureFacts & { above: { car: Car; failing: FailingTest[] }[] };

/** The summary note of a car whose failure was sent to the red-main check (redmain.ts); it is sent there once per car. */
export const OUTSIDE_NOTE = "its new failures point outside the car";

// ---- the decision (pure) ------------------------------------------------------------

/** The runs a rerun covers: every run of the tip that did not succeed, running ones included (they are cancelled first). */
const rerunIds = (reading: CarCiReading): number[] => reading.runs.filter((r) => r.conclusion !== "success").map((r) => r.runId);

/**
 * What to do with red car `car`. Pure. `params.runs` is the number of parts a split may use (the runs free for it). A failure seen
 * before the last rerun was asked for is that rerun's, so the car waits for it.
 */
export function decideFailure(car: Car, reading: CarCiReading, facts: FailureFacts, params: Params): FailureVerdict {
  // A failure older than the rerun is the rerun's to replace while a run still goes, or GitHub has not started it yet. Once every run
  // ended past that grace with the old failure, the rerun never ran, and the car is handled without it.
  const rerunPending = reading.runs.some((r) => r.conclusion === null) || Date.parse(reading.at) - Date.parse(car.ciRerunAt ?? reading.at) < RERUN_START_GRACE_MS;
  if (car.ciRerunAt && (!reading.first || reading.first.at <= car.ciRerunAt) && rerunPending) return { kind: "wait", why: "rerun-running" };
  if (facts.failing === "unread") return { kind: "wait", why: facts.belowRunning ? "below-running" : "log-unread" };
  // Nothing new against the baseline: the car's run counts by the red-main rule, which landing reads.
  if (!facts.failing.length) return { kind: "wait", why: "tip-run" };
  const requeue = [...new Set(facts.wrong.map((e) => e.number))];
  if (!requeue.length) {
    if (facts.knownFlake && car.ciReruns === 0) return { kind: "rerun", why: "known-flake", runIds: rerunIds(reading) };
    if (Array.isArray(facts.culprits) && facts.culprits.length) return { kind: "eject", culprits: facts.culprits };
    if (facts.culprits === "asking") return { kind: "wait", why: "culprit-call" };
    if (facts.culprits === "flake" && car.ciReruns === 0) return { kind: "rerun", why: "model-flake", runIds: rerunIds(reading) };
  }
  if (facts.belowRunning) return { kind: "wait", why: "below-running" };
  const back = requeue.length ? { requeue } : {};
  if (car.members.length === 1) {
    if (car.ciReruns === 0) return { kind: "rerun", why: "single", runIds: rerunIds(reading), ...back };
    const m = car.members[0]!;
    return { kind: "eject", culprits: [{ number: m.number, head: m.head, car: car.id, source: "split", reason: "it failed alone in a car of its own, also after a rerun of the failed jobs" }] };
  }
  return { kind: "split", parts: splitParts(car.members, Math.max(2, params.runs)), ...back };
}

/**
 * K stacked parts of a red car's members, in order, as even as the count allows (earlier parts take the extra). Each part is built on
 * the one before it, so the first part that fails holds the culprit and every part below it holds none.
 */
export function splitParts(members: readonly CarMember[], k: number): CarMember[][] {
  const n = Math.max(1, Math.min(k, members.length));
  const size = Math.floor(members.length / n);
  const extra = members.length % n;
  const out: CarMember[][] = [];
  let at = 0;
  for (let i = 0; i < n; i++) {
    const take = size + (i < extra ? 1 : 0);
    out.push(members.slice(at, at + take));
    at += take;
  }
  return out.filter((p) => p.length);
}

/** The verdicts that mean the car has no culprit of its own: where a failure that points outside the car is checked first. */
const noCulprit = (v: FailureVerdict): boolean =>
  v.kind === "split" || (v.kind === "rerun" && v.why === "single") || (v.kind === "eject" && v.culprits.every((c) => c.source === "split"));

// ---- the facts ----------------------------------------------------------------------

/** A car's new failures against its baseline (redmain.ts), or `unread` while either side's log is not read. */
async function newOf(ctx: PassCtx, train: Train, car: Car, o: FailureOptions): Promise<FailingTest[] | "unread"> {
  if (o.newFailuresOf) return o.newFailuresOf(ctx, train, car);
  const [tip, base] = await Promise.all([ctx.ci.failing(car), carBaseline(ctx, train, car, o.readings)]);
  if (tip === "unread" || base.failing === "unread") return "unread";
  return newFailures(tip, base.failing);
}

/**
 * The open ejections of the eject that rebuilt car `car`, all recorded at one time. An eject rebuilds the red car and every car above
 * it, each from its own old car (`parentId`), so the red car the PRs were ejected from is the parent or a car below it.
 */
async function lineageOf(ctx: PassCtx, car: Car): Promise<Ejection[]> {
  if (car.parentId === null) return [];
  const open = await loadEjections(ctx.db, ctx.repo, { open: true });
  if (!open.length) return [];
  let id: number | null = car.parentId;
  for (let steps = 0; id !== null && steps < 64; steps++) {
    const first = open.find((e) => e.car === id);
    if (first) return open.filter((e) => e.at === first.at);
    id = (await loadCars(ctx.db, [id])).get(id)?.below ?? null;
  }
  return [];
}

/** The failing entries of the cars the ejections came out of, as ids. */
async function ejectedFailures(ctx: PassCtx, ejections: readonly Ejection[]): Promise<Set<string>> {
  const cars = await loadCars(ctx.db, [...new Set(ejections.flatMap((e) => (e.car === null ? [] : [e.car])))]);
  const out = new Set<string>();
  for (const c of cars.values()) {
    const f = await ctx.ci.failing(c);
    if (f !== "unread") for (const t of f) out.add(t.id);
  }
  return out;
}

/** Whether `car` is the highest car of the rebuild it came from (its burst): its run holds every PR of that rebuild. */
const topOfLineage = (train: Train, car: Car): boolean => {
  const same = stackOf(train).filter((c) => c.burstId === car.burstId);
  return same[same.length - 1]?.id === car.id;
};

/** The default log reader: the failed checks of the car's tip with their log tails. Read-only. */
async function readCarFailure(ctx: PassCtx, car: Car): Promise<CiFailure | null> {
  const gh = async (args: string[]): Promise<string> => {
    const r = await ctx.deps.exec("gh", args);
    if (r.code !== 0) throw new Error((r.stderr || r.stdout || `gh exited ${r.code}`).replace(/\s+/g, " ").slice(0, 300));
    return r.stdout;
  };
  try {
    const r = await readFailure(gh, ctx.repo, car.tip, await optionalChecks(ctx.db, ctx.repo));
    return r.kind === "skip" ? null : r.failure;
  } catch {
    return null;
  }
}

const isRunning = (r: CarCiReading | undefined): boolean => !r || (r.state !== "green" && r.state !== "failed");

/**
 * The facts decideFailure needs about red car `car`: its new failures, known flakes, culprits, the car below, earlier ejections, and
 * the failed cars above it. Asking the model is part of reading the culprits: the call is queued once (recorded on the car) and read
 * once per pass until it ends. The model is not asked while a car below still runs, in a dry run, or for a car of one PR.
 */
export async function failureFacts(ctx: PassCtx, train: Train, car: Car, reading: CarCiReading, o: FailureOptions = {}): Promise<RedFacts> {
  const readings = o.readings ?? new Map([[car.id, reading]]);
  const idx = train.cars.findIndex((c) => c.id === car.id);
  const belowRunning = train.cars.slice(0, idx).some((c) => isRunning(readings.get(c.id)));
  const aboveCars = train.cars.slice(idx + 1).filter((c) => c.burstId !== null && (c.firstFailedAt !== null || readings.get(c.id)?.state === "failed"));
  const failing = await newOf(ctx, train, car, o);
  const above: RedFacts["above"] = [];
  for (const c of aboveCars) { const f = await newOf(ctx, train, c, o); above.push({ car: c, failing: f === "unread" ? [] : f }); }
  const facts: RedFacts = { failing, knownFlake: false, culprits: "none", belowRunning, wrong: [], above };
  if (failing === "unread" || !failing.length) return facts;
  const lineage = await lineageOf(ctx, car);
  if (lineage.length) {
    const before = await ejectedFailures(ctx, lineage);
    if (failing.some((t) => before.has(t.id))) return { ...facts, wrong: lineage };
  }
  const cfg = await flakeConfig(ctx.db, ctx.now.getTime());
  if (cfg.reruns > 0 && await knownFlakesIn(ctx.db, ctx.repo, failing, cfg)) {
    if (car.ciReruns === 0) return { ...facts, knownFlake: true };
  }
  if (car.members.length < 2) return facts;
  const readLog = o.readLog ?? readCarFailure;
  const logs = new Map<number, CiFailure>();
  const logOf = async (c: Car): Promise<CiFailure | null> => {
    if (!logs.has(c.id)) { const f = await readLog(ctx, c); if (f) logs.set(c.id, f); }
    return logs.get(c.id) ?? null;
  };
  const traced = async (c: Car): Promise<Culprit[]> => {
    const f = await logOf(c);
    if (!f) return [];
    try {
      return await traceCulprits(ctx.git, c, f);
    } catch (e) {
      ctx.log(`  ${c.branch}: the failure could not be traced: ${String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 120)}`);
      return [];
    }
  };
  const own = await traced(car);
  if (own.length) {
    const more: Culprit[] = [];
    for (const a of above) if (a.failing.length) more.push(...await traced(a.car));
    return { ...facts, culprits: [...own, ...more] };
  }
  const calls = o.culprit === undefined ? modelCulpritCalls : o.culprit;
  const cars = [car, ...aboveCars];
  if (car.culpritCall !== null) {
    // The read ended before the car's rerun: its answer was used; the rerun failing again leaves no culprit.
    if (car.ciReruns > 0 || !calls) return facts;
    const read = await calls.read(ctx.db, car.culpritCall, cars.flatMap((c) => c.members.map((m) => m.number)));
    if (read.state === "waiting") return { ...facts, culprits: "asking" };
    return { ...facts, culprits: culpritsOf(read, cars, ctx.log) };
  }
  if (!calls || belowRunning || ctx.dryRun) return facts;
  for (const c of aboveCars) await logOf(c);
  await logOf(car);
  const ask = await culpritAsk(ctx.db, ctx.git, car, aboveCars, logs);
  if (!ask) return facts;
  const id = await calls.ask(ctx.db, ask);
  await updateCars(ctx.db, ctx.repo, [{ id: car.id, at: ctx.now.toISOString(), set: { culpritCall: id, summary: "its CI failed and the log traces to no PR; a model read of the failure is asked" }, onlyIf: ACTIVE_BATCH }]);
  ctx.log(`  ${car.branch}: the failure traces to no PR; asked a model read of it (call ${id})`);
  return { ...facts, culprits: "asking" };
}

// ---- carrying a verdict out -----------------------------------------------------------

const WAIT_NOTE: Record<Extract<FailureVerdict, { kind: "wait" }>["why"], string> = {
  "below-running": "its CI failed; it waits for the car below, whose CI still runs",
  "culprit-call": "its CI failed and the log traces to no PR; it waits for the model read of the failure",
  "log-unread": "its CI failed; it waits until the failure log can be read",
  "rerun-running": "its failed jobs were rerun; it waits for the rerun",
  "tip-run": "its CI failed with nothing new against its base",
  // Starts with OUTSIDE_NOTE: the car stays marked as sent to the red-main check.
  "main-rerun": `${OUTSIDE_NOTE}; it waits for CI on the default branch's tip`,
};

const list = (ns: readonly number[]): string => ns.map((n) => `#${n}`).join(", ");

/** The default StartLayers: builds the parts in the cache, opens them as one burst and starts each car's CI. */
export async function startLayers(ctx: PassCtx, input: StartInput): Promise<Car[]> {
  const layers = input.layers;
  if (ctx.dryRun) {
    for (const [i, l] of layers.entries()) for (const p of l) await ctx.emit({ kind: "dry-run", item: { repo: ctx.repo, number: p.number }, head: p.head, would: `join car ${input.belowCount + i + 1} of a rebuild: ${input.why}` });
    return [];
  }
  const at = ctx.now.toISOString();
  const actor = await pipelineActor(ctx.db, ctx.repo, ctx.deps.exec, ctx.deps.bot);
  const resolution = resolutionLookup(ctx.db, ctx.repo, ctx.git);
  const authors = await queueAuthors(ctx.db, ctx.queue);
  const news: NewCar[] = [];
  let cur = input.base;
  for (const layer of layers) {
    if (!layer.length) continue;
    const built = await buildCar(ctx.git, { repo: ctx.repo, base: cur, prs: layer, who: { name: actor.name, email: actor.email }, authors, resolution });
    for (const e of resolutionEvents(ctx.repo, built)) await ctx.emit(e);
    for (const l of built.later) await ctx.emit({ kind: "left-car", item: { repo: ctx.repo, number: l.number }, car: input.splitOf, reason: l.why });
    if (!built.merged.length) continue;
    news.push({
      repo: ctx.repo, base: cur, tip: built.tip, below: news.length ? null : input.below?.id ?? null, root: input.root, state: "checking",
      members: built.merged.map((m) => ({ number: m.number, head: m.head, resolved: m.resolved })), splitOf: input.splitOf, summary: input.why,
    });
    cur = built.tip;
  }
  const cars = await openBurst(ctx.db, news, at, `train-${ctx.repo}-${at.replace(/[-:]/g, "").slice(0, 15)}`);
  const live = [...(await loadTrain(ctx.db, ctx.repo)).cars.map((c) => c.id)];
  for (const c of cars) await ctx.git.keepCar(c.id, c.tip, live);
  const of = input.belowCount + cars.length;
  for (const [i, car] of cars.entries()) {
    const r = await ctx.ci.start(car);
    if (r.ok) await updateCars(ctx.db, ctx.repo, [{ id: car.id, at, set: { state: "open", pr: r.pr, fork: r.fork, prAt: r.at }, onlyIf: ACTIVE_BATCH }]);
    else {
      await updateCars(ctx.db, ctx.repo, [{ id: car.id, at, set: { summary: `${input.why}; its CI did not start: ${r.error.replace(/\s+/g, " ").slice(0, 200)}` }, onlyIf: ACTIVE_BATCH }]);
      ctx.log(`  ${car.branch}: its CI did not start: ${r.error.slice(0, 200)}`);
    }
    for (const m of car.members) {
      await ctx.emit({ kind: "joined-car", item: { repo: ctx.repo, number: m.number }, head: m.head, car: car.id, place: { in: "car", car: car.id, index: input.belowCount + i + 1, of, minutesLeft: null } });
    }
  }
  return cars;
}

/** Ends cars: closes their integration PRs (which cancels their runs) and records their end state. */
async function endCars(ctx: PassCtx, cars: readonly { car: Car; state: "failed" | "split" | "superseded"; summary: string }[]): Promise<void> {
  for (const c of cars) await ctx.ci.close(c.car, c.summary);
  await updateCars(ctx.db, ctx.repo, cars.map((c): CarUpdate => ({ id: c.car.id, at: ctx.now.toISOString(), set: { state: c.state, summary: c.summary }, onlyIf: ACTIVE_BATCH })));
}

/** The wrongly ejected PRs go back to the queue, and their ejections are settled `wrong`. */
async function requeue(ctx: PassCtx, wrong: readonly Ejection[]): Promise<void> {
  if (!wrong.length) return;
  await settleEjections(ctx.db, ctx.repo, wrong.map((e) => e.id), "wrong");
  for (const e of wrong) {
    await ctx.emit({ kind: "left-car", item: { repo: ctx.repo, number: e.number }, car: e.car ?? 0, reason: "its ejection did not remove the failure: the car rebuilt without it failed the same way, so it goes back to the queue" });
  }
  ctx.log(`  ejections of ${list(wrong.map((e) => e.number))} did not remove the failure; back to the queue`);
}

/** Carries out `verdict` for red car `car`. Returns the train after. */
export async function applyVerdict(ctx: PassCtx, train: Train, car: Car, reading: CarCiReading, facts: RedFacts, verdict: FailureVerdict, o: FailureOptions = {}): Promise<Train> {
  const at = ctx.now.toISOString();
  const note = async (summary: string): Promise<void> => {
    if (car.summary === summary || ctx.dryRun) return;
    await updateCars(ctx.db, ctx.repo, [{ id: car.id, at, set: { summary }, onlyIf: ACTIVE_BATCH }]);
    ctx.log(`  ${car.branch}: ${summary}`);
  };
  const dry = async (would: string, members: readonly CarMember[] = car.members): Promise<Train> => {
    for (const m of members) await ctx.emit({ kind: "dry-run", item: { repo: ctx.repo, number: m.number }, head: m.head, would });
    return train;
  };
  if (verdict.kind === "wait") { await note(WAIT_NOTE[verdict.why]); return train; }
  if (verdict.kind === "outside") {
    const summary = `${OUTSIDE_NOTE}: ${verdict.failing.slice(0, 3).map((t) => t.id).join(", ")}; CI runs once on the default branch's tip`;
    if (ctx.dryRun) return dry(`wait: ${summary}`);
    await note(summary);
    await handleRedMain(ctx, train, car, verdict.failing);
    return train;
  }
  const idx = train.cars.findIndex((c) => c.id === car.id);
  const below = idx > 0 ? train.cars[idx - 1]! : null;
  const above = train.cars.slice(idx + 1).filter((c) => c.burstId !== null);
  const start = o.start ?? startLayers;

  if (verdict.kind === "rerun") {
    const why = verdict.why === "known-flake" ? "only known flakes of the repo failed" : verdict.why === "model-flake" ? "a model read judges the failure a flake" : "it holds one PR";
    if (ctx.dryRun) return dry(`rerun the failed jobs of car ${car.branch} once: ${why}`);
    await requeue(ctx, facts.wrong);
    // GitHub reruns the failed jobs of a run only once it has ended: the runs still going are cancelled, and their jobs rerun too.
    if (reading.runs.some((r) => r.completedAt === null && !r.cancelled)) await ctx.ci.cancel(car);
    if (!await ctx.ci.rerunFailed(car, verdict.runIds)) {
      await note(`its CI failed (${why}); the rerun of its failed jobs was refused and is asked again`);
      return train;
    }
    await updateCars(ctx.db, ctx.repo, [{ id: car.id, at, set: { ciReruns: car.ciReruns + 1, ciRerunAt: at, firstFailedAt: null, failedJob: null, summary: `its CI failed (${why}); its failed jobs are rerun once` }, onlyIf: ACTIVE_BATCH }]);
    ctx.log(`  ${car.branch}: ${why}; reran its failed jobs once`);
    return await loadTrain(ctx.db, ctx.repo);
  }

  if (verdict.kind === "eject") {
    const names = verdict.culprits.map((c) => c.number);
    const summary = `its CI failed; ${list(names)} ${names.length === 1 ? "is" : "are"} ejected and the cars behind are rebuilt without ${names.length === 1 ? "it" : "them"}`;
    if (ctx.dryRun) {
      for (const c of verdict.culprits) await ctx.emit({ kind: "dry-run", item: { repo: ctx.repo, number: c.number }, head: c.head, would: `eject from car ${car.branch}: ${c.reason}` });
      return train;
    }
    await requeue(ctx, facts.wrong);
    await recordEjections(ctx.db, verdict.culprits.map((c) => ({ repo: ctx.repo, number: c.number, head: c.head, car: c.car, at, source: c.source, reason: c.reason })));
    const failingOf = (id: number): FailingTest[] => (id === car.id ? (facts.failing === "unread" ? [] : facts.failing) : facts.above.find((a) => a.car.id === id)?.failing ?? []);
    for (const c of verdict.culprits) {
      await ctx.emit({ kind: "ejected", item: { repo: ctx.repo, number: c.number }, head: c.head, car: c.car, source: c.source, reason: c.reason, failing: failingOf(c.car) });
    }
    ctx.log(`  ${car.branch}: ejected ${verdict.culprits.map((c) => `#${c.number} (${c.source}: ${c.reason})`).join("; ")}`);
    // The rebuild ends the red car and every car above it and rebuilds their other PRs at once (outside.ts). The culprits leave
    // through their `ejected` event, not as PRs back in the queue.
    const drop = new Set(names);
    const quiet: PassCtx = { ...ctx, emit: (e) => (e.kind === "left-car" && drop.has(e.item.number) ? Promise.resolve() : ctx.emit(e)) };
    await rebuildFrom(quiet, train, stackOf(train).findIndex((c) => c.id === car.id), car.base, `Closing: ${summary}.`, { ...o.rebuild, drop });
    await updateCars(ctx.db, ctx.repo, [{ id: car.id, at, set: { state: "failed", summary } }]);
    return await loadTrain(ctx.db, ctx.repo);
  }

  // split
  const parts = verdict.parts;
  if (ctx.dryRun) return dry(`split car ${car.branch} into ${parts.length} stacked parts`);
  await requeue(ctx, facts.wrong);
  const summary = `its CI failed and no PR was named; split into ${parts.length} stacked parts`;
  await endCars(ctx, [
    { car, state: "split", summary },
    ...above.map((c) => ({ car: c, state: "superseded" as const, summary: `the car below it (${car.branch}) failed and was split` })),
  ]);
  const byNumber = new Map(ctx.queue.map((w) => [w.item.number, w]));
  const still = (m: CarMember): boolean => byNumber.get(m.number)?.head === m.head;
  for (const m of car.members) if (!still(m)) await ctx.emit({ kind: "left-car", item: { repo: ctx.repo, number: m.number }, car: car.id, reason: "it left the queue or has a new head" });
  // The cars above go back to the queue: the close rule stacks them again on the parts within the runs left.
  for (const c of above) for (const m of c.members) await ctx.emit({ kind: "left-car", item: { repo: ctx.repo, number: m.number }, car: c.id, reason: `the car below it (${car.branch}) failed and was split` });
  const layers = parts.map((p) => p.filter(still).map((m) => ({ number: m.number, head: m.head }))).filter((l) => l.length);
  if (layers.length) await start(ctx, { below, belowCount: idx, base: car.base, root: car.root, layers, splitOf: car.id, why: `a part of ${car.branch}, which failed with no PR named` });
  return await loadTrain(ctx.db, ctx.repo);
}

// ---- outside failures, settled ejections, learned flakes --------------------------------

/** The file of a failure location `file:line`. */
const fileOf = (location: string): string => location.replace(/:\d+(?::\d+)?$/, "");

/**
 * The failures of the red car and the failed cars above it that point outside them (redmain.ts outsideFailures). A failure counts as
 * explained by a car when it names no location, or its location's file is one a PR of the car changes.
 */
async function outsideOf(ctx: PassCtx, car: Car, facts: RedFacts): Promise<FailingTest[]> {
  if (facts.failing === "unread" || car.summary?.startsWith(OUTSIDE_NOTE)) return [];
  const cars = [{ car, failing: facts.failing }, ...facts.above.filter((a) => a.failing.length)];
  try {
    const rows = [];
    for (const c of cars) {
      const files = new Set<string>();
      for (const m of c.car.members) {
        const r = await ctx.git.git(["diff", "--name-only", "--no-renames", `${c.car.base}...${m.head}`]);
        if (r.code === 0) for (const f of r.stdout.split("\n")) if (f.trim()) files.add(f.trim());
      }
      rows.push({ car: c.car, failing: c.failing, explained: c.failing.filter((t) => !t.location || files.has(fileOf(t.location))) });
    }
    return outsideFailures(rows);
  } catch (e) {
    ctx.log(`  ${car.branch}: the outside check failed: ${String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 120)}`);
    return [];
  }
}

/**
 * For the cars that read green: the ejections of the eject that built them are settled `held` once the highest car of that rebuild
 * is green (the failure left with the PRs), and a car whose failed jobs were rerun and passed teaches its failures as flakes.
 */
async function settleGreen(ctx: PassCtx, train: Train, readings: ReadonlyMap<number, CarCiReading>): Promise<void> {
  if (ctx.dryRun) return;
  for (const car of train.cars) {
    if (readings.get(car.id)?.state !== "green") continue;
    if (car.parentId !== null && topOfLineage(train, car)) {
      const lineage = await lineageOf(ctx, car);
      if (lineage.length) { await settleEjections(ctx.db, ctx.repo, lineage.map((e) => e.id), "held"); ctx.log(`  ${car.branch}: green without ${list(lineage.map((e) => e.number))}: their ejections held`); }
    }
    if (car.ciReruns > 0) {
      // What failed before the rerun is the read stored then; a read of the green tip now names nothing that failed.
      const stored = await loadPrHeadFailures(ctx.db, ctx.repo, car.tip);
      if (stored?.state !== "read" || !car.ciRerunAt || stored.readAt > car.ciRerunAt) continue;
      const failing = storedFailing(stored.keys);
      await learnFlakes(ctx.db, ctx.repo, car.tip, passedSince(failing, new Set(failing.flatMap((t) => (t.check ? [t.check] : [])))), ctx.now);
    }
  }
}

/**
 * Handles the train's red cars (`readings` holds every car's reading by id): the lowest red car is decided and carried out (the cars
 * above it hold its PRs, so their own turn comes after it). Green cars settle the ejections behind them first. Returns the train after.
 */
export async function handleFailures(ctx: PassCtx, train: Train, readings: ReadonlyMap<number, CarCiReading>, o: FailureOptions = {}): Promise<Train> {
  await settleGreen(ctx, train, readings);
  const idx = train.cars.findIndex((c) => c.burstId !== null && readings.get(c.id)?.state === "failed");
  if (idx < 0) return train;
  const car = train.cars[idx]!;
  const reading = readings.get(car.id)!;
  const facts = await failureFacts(ctx, train, car, reading, { ...o, readings });
  if (facts.failing !== "unread" && !facts.failing.length) {
    // Nothing new: the landing decides once everything ended, which a required check that never reports keeps from happening.
    if (reading.unreported?.length && !ctx.dryRun) {
      const summary = `${UNREPORTED_NOTE}: ${reading.unreported.join(", ")}`;
      if (car.summary !== summary) await updateCars(ctx.db, ctx.repo, [{ id: car.id, at: ctx.now.toISOString(), set: { summary }, onlyIf: ACTIVE_BATCH }]);
    }
    return train;
  }
  let verdict = decideFailure(car, reading, facts, { ...ctx.params, runs: Math.max(2, ctx.params.runs - idx) });
  if (noCulprit(verdict) && facts.failing !== "unread") {
    // A car already sent to the red-main check waits for the run on the default branch's tip before it is split or ejected.
    if (car.summary?.startsWith(OUTSIDE_NOTE)) {
      if (await mainRerunWaits(ctx, train, car, facts.failing, car.updatedAt)) verdict = { kind: "wait", why: "main-rerun" };
    } else {
      const out = await outsideOf(ctx, car, facts);
      if (out.length) verdict = { kind: "outside", failing: out };
    }
  }
  // A rebuilt car at the top of its rebuild that fails, but not the way its parent did: the ejections behind it held.
  if (verdict.kind !== "wait" && !facts.wrong.length && !facts.belowRunning && car.parentId !== null && topOfLineage(train, car) && !ctx.dryRun) {
    const lineage = await lineageOf(ctx, car);
    if (lineage.length) await settleEjections(ctx.db, ctx.repo, lineage.map((e) => e.id), "held");
  }
  return await applyVerdict(ctx, train, car, reading, facts, verdict, o);
}
