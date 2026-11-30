// Core v2 jobs (T2.7): the runner steps that run the reducer, tasks, the outbox and the sweep. Each does nothing while
// the core_v2 setting is off. Registered as steps item, task, effects and sweep (src/runner/steps.ts) and queued by the
// core's schedule (src/runner/core-schedule.ts).
import type { Db } from "../db/index.ts";
import { sessionDeps as realSessionDeps, runTask, sweepSessions, type SessionDeps } from "../task/session.ts";
import { cancelGateBuildTasks } from "../task/stop.ts";
import { gate, gateDeps as realGateDeps, type GateDeps } from "../task/gate.ts";
import { effectWritersInstalled, installEffectWriters, runOutbox, sendEffect, type EffectSender } from "../effects/outbox.ts";
import { coreWriters } from "../effects/writers.ts";
import { mergeAdapter, type MergeAdapter, type MergeEvent, type MergeJob, type MergePass } from "../merge/adapter.ts";
import { queueStatusEffects } from "../prstatus/write.ts";
import { KINDS } from "../task/kinds/index.ts";
import { HARNESS_KINDS, type InfraLayer, type KindModule, type RunEnd, type Task, type TaskKind, type TaskRun } from "../task/contract.ts";
import { itemId, refs, type Facts, type ItemKey, type ItemRow, type ItemEvent, type RecheckEvent, type RecheckKey } from "../item/contract.ts";
import { loadQuiet } from "../data/security/index.ts";
import { drainInbox, emit } from "../item/events.ts";
import { inboxDue, releaseFailedInbox, unrepliedMessages } from "../data/item/index.ts";
import { t } from "../i18n/index.ts";
import { recheckItem, reduce, reduceItem } from "../item/reduce.ts";
import { loadFacts, prefetchFreshness, workspaceSlotFree } from "../item/facts.ts";
import { queuedHold } from "../item/next.ts";
import { sweep } from "../item/sweep.ts";
import { infraLayerOf } from "../effects/infra.ts";
import { StoppedError } from "../agents/call.ts";
import { withdrawCall } from "../remote/calls.ts";
import { HarnessFault } from "../task/session.ts";
import { codeVersion, loadCoreHealth, released, releaseFaults, storeLayerHealth } from "./core-health.ts";
import { emitAutoEligible } from "../item/auto-rule.ts";
import { probedLayers, probeLayers } from "../effects/infra.ts";
import { infraWaitLayers, itemsInStates, loadItemRows, mergeQueueRepos, waitsDue } from "../data/item/index.ts";
import { overdueNotices } from "../item/notices.ts";
import { dueEffects, insertEffects } from "../data/effects/index.ts";
import { endedRunsOfRunningTasks, endRun, insertRun, liveRuns, loadTask, moveTask, queuedTasks } from "../data/task/index.ts";
import { freshConfig, loadTrackedRepos, SETTINGS, writeSetting } from "../data/control/index.ts";
import { activeBatchRepos } from "../data/merge/index.ts";
import { loadLaneState, loadLiveJobs, saveLaneState, saveSweepMark } from "../data/jobs/index.ts";
import { MESSAGE_PREFIX, READ_STEP } from "../commands/request.ts";
import { loadRouteView, routeTasks } from "./core-route.ts";
import { Client, type Querier } from "../mirror.ts";
import { ciReadWork, readCi } from "../item/ci-poll.ts";
import { clearPassFaults, loadPassFaults, recordPassFault, type PassKind } from "./core-pass-faults.ts";

export type StepReport = { did: number; note?: string };

/**
 * The seams below the core steps: Task Runner turns and workspace pods (`session`), the gate's lint, push check and push
 * (`gate`), the effect sender (`send`), the merge mechanics (`merge`), the layers' health checks (`probe`) and the GitHub
 * reader of the CI read (`querier`). Each absent one is the real one (`sessionDeps`, `gateDeps`, `sendEffect`, `mergeAdapter`,
 * `probeLayers`, a GraphQL `Client`), except `probe` when a fake `session` is given and `querier` when a fake `send` is given:
 * the simulator and the smoke scenario check no real layer and read no real GitHub. `querier` null reads no CI. `now` is the clock the steps stamp what
 * happens after their start with (a claim, a run's end, a merge pass's events); the wall clock when absent. `kinds` replaces
 * task kinds (src/task/kinds) by name. `codeVersion` is the version of the running code (codeVersion when absent).
 */
export type CoreDeps = {
  session: SessionDeps; gate: GateDeps; send: EffectSender; merge: MergeAdapter; probe?: typeof probeLayers; querier?: Querier | null;
  now?: () => string; kinds?: Partial<Record<TaskKind, KindModule>>; codeVersion?: string;
};

/** What a step's job adds: the job a merge pass runs in, the one task a task job works, and the job's log. */
export type StepOptions = {
  /** The runner job the step runs in (its id and resume count); a merge pass's started calls are checked by it. */
  job?: MergeJob;
  /** A task job's task; without it the task step claims and runs every task it may (the simulator's one lane). */
  taskId?: number;
  log?: (line: string) => void;
};

const OFF: StepReport = { did: 0, note: "the core is off" };
const wall = () => new Date().toISOString();

export async function coreOn(db: Db): Promise<boolean> {
  return (await freshConfig(db, [SETTINGS.coreV2.name])).coreV2;
}

// ---- item ---------------------------------------------------------------------------------------------------------------

/** Least time between two runs of a layer's health check while an item waits on the layer or its last check failed. */
export const LAYER_PROBE_MS = 5 * 60_000;

/**
 * The time-due re-check: every item whose wait comes due by time between the previous run's `now` and this one (a backoff,
 * a limit's `until`, an infra wait's hourly mark) goes through the reducer again, after the layers' health (healthFlips).
 * Events themselves are applied where they are emitted (src/item/events.ts); this is the one time-driven re-check.
 */
export async function itemStep(db: Db, now: string, deps?: Partial<CoreDeps>, _o?: StepOptions): Promise<StepReport> {
  if (!(await coreOn(db))) return OFF;
  const flips = await healthFlips(db, now, deps);
  // Events a commit stored and never applied (a crash, a failed reduce whose retry came due).
  const drained = await drainInbox(db, now);
  const mark = (await freshConfig(db, [SETTINGS.coreDueAt.name])).coreDueAt;
  if (mark !== null && mark >= now) return { did: flips + drained };
  const out = await reduce(db, { kind: "time-due", at: now, keys: [] }, mark !== null ? { after: mark } : {});
  await writeSetting(db, SETTINGS.coreDueAt.name, now);
  return { did: out.filter((r) => r.changed).length + flips + drained };
}

/**
 * `health-changed` for each layer whose health changed, as stored in the database (src/runner/core-health.ts), so a flip is
 * seen once whichever job finds it. The first item step under new code releases AutoCraft's own faults and re-checks every
 * item that waits on an infra layer or asks failed-twice; a restart of the same code does not. Then the checks due (layersToProbe) run, and an
 * infra wait on a layer whose result flipped is re-checked.
 */
async function healthFlips(db: Db, now: string, deps?: Partial<CoreDeps>): Promise<number> {
  let n = 0;
  if (await releaseFaults(db, deps?.codeVersion ?? codeVersion(), now)) {
    // Events the reducer failed on to the end of the retry series: new code may apply them.
    await releaseFailedInbox(db, now);
    await emit(db, { kind: "health-changed", layer: "harness", healthy: true, at: now, keys: [{ kind: "infra", ref: "harness" }] });
    n++;
  }
  const probe = deps?.probe ?? (deps?.session ? null : probeLayers);
  if (!probe) return n;
  const layers = await layersToProbe(db, Date.parse(now));
  if (!layers.length) return n;
  for (const { layer, healthy } of await storeLayerHealth(db, await probe(db, layers), now)) {
    await emit(db, { kind: "health-changed", layer, healthy, at: now, keys: [{ kind: "infra", ref: layer }] });
    n++;
  }
  return n;
}

/**
 * The layers whose health check is due: a layer with a check that an item waits on in an infra wait, or whose last check
 * failed, and that was not checked in the last LAYER_PROBE_MS. Layers nothing waits on are not checked.
 */
async function layersToProbe(db: Db, nowMs: number): Promise<InfraLayer[]> {
  const seen = (await loadCoreHealth(db)).layers;
  const waited = new Set<string>(await infraWaitLayers(db));
  return probedLayers().filter((l) => {
    const s = seen[l];
    if (!waited.has(l) && s?.healthy !== false) return false;
    return !s || nowMs - Date.parse(s.at) >= LAYER_PROBE_MS;
  });
}

/** Whether an item step has work: a wait comes due after the last one's mark, new code to release faults, a health check or a stored event due. */
export async function itemWork(db: Db, now: string): Promise<boolean> {
  if (!(await released(db, codeVersion()))) return true;
  if ((await layersToProbe(db, Date.parse(now))).length) return true;
  if (await inboxDue(db, now)) return true;
  const mark = (await freshConfig(db, [SETTINGS.coreDueAt.name])).coreDueAt;
  if (mark !== null && mark >= now) return false;
  return (await waitsDue(db, now, { ...(mark !== null && { after: mark }), limit: 1 })).length > 0;
}

// ---- task ---------------------------------------------------------------------------------------------------------------

/** Runs this process executes now: the task step neither claims nor reaps them. */
const executing = new Set<number>();

/**
 * Every queued model task a Task Runner may take now with the login it is bound to, in claim order (core-route.ts routeTasks:
 * heaviest item first, each person's own work on their runner before work nobody asked them for): a read-only task whatever
 * its item waits on, a pushing one of an item that works or waits for a runner, none in its backoff. The schedule and every
 * task job read the same order over all queued tasks, so a job claims only what this order gives its task.
 */
async function routedTasks(db: Db, now: string): Promise<Map<number, { task: Task; login: string }>> {
  const queued = (await queuedTasks(db, { limit: 500 })).filter((t) => !HARNESS_KINDS.includes(t.kind) && !(t.notBefore !== null && t.notBefore > now));
  if (!queued.length) return new Map();
  const rows = await loadItemRows(db, queued.map((t) => t.item));
  const cands = queued.flatMap((task) => {
    const row = rows.get(itemId(task.item));
    return row && (!task.pushes || row.state === "working" || (row.state === "waiting" && row.wait?.kind === "runner")) ? [{ task, row }] : [];
  });
  cands.sort((a, b) => b.row.weight - a.row.weight || a.task.id - b.task.id);
  // A question on a quiet pull request runs only on its sender's own runner (core-route.ts asksElsewhere).
  const asks = [...new Set(cands.flatMap(({ task, row }) => (task.kind === "do" && !task.pushes && row.kind === "pr" ? [itemId(task.item)] : [])))];
  const quiet = asks.length ? await loadQuiet(db, asks) : new Set<string>();
  const routes = routeTasks(await loadRouteView(db, Date.parse(now)), cands.map((c) => ({ ...c, quiet: quiet.has(itemId(c.task.item)) })));
  return new Map(cands.flatMap(({ task }) => { const r = routes.get(task.id); return r ? [[task.id, { task, login: r.login }] as const] : []; }));
}

/**
 * The queued tasks a Task Runner may claim now (routedTasks), each with the login it goes to, of those `only` names (every one
 * when absent): a task whose hold (src/item/next.ts queuedHold) is the runner wait. A pause, a backoff, an infra or a pod
 * wait keeps a task queued. Harness tasks are claimed by the reducer itself.
 */
async function claimable(db: Db, now: string, only?: number): Promise<{ task: Task; login: string }[]> {
  const routed = [...(await routedTasks(db, now)).values()].filter(({ task }) => only === undefined || task.id === only);
  const facts = new Map<string, Facts | null>();
  const out: { task: Task; login: string }[] = [];
  for (const r of routed) {
    const id = itemId(r.task.item);
    if (!facts.has(id)) facts.set(id, await loadFacts(db, r.task.item, now));
    const f = facts.get(id);
    if (!f) continue;
    const hold = queuedHold(r.task, f);
    if (hold !== "harness" && hold.kind === "runner") out.push(r);
  }
  return out;
}

/**
 * Claims queued tasks for Task Runners and runs them, each to its end, at once beside each other. A harness task's run,
 * which the reducer claimed in its own transaction, is run here too. A claimed run this process does not execute is lost
 * (the job that ran it ended): it ends as infra on the runner layer, and the retry rule backs it off.
 *
 * With `o.taskId` (a task job) only that task: claimed when it may be; its harness run run; or its open run ended as lost
 * when a job before this one left it (a runner-claimed run, or a harness run when this job resumed: `o.job.resumes > 0`).
 * A task's jobs never overlap (src/runner/core-schedule.ts), so the Task Runner run a resumed job finds is the one this job
 * began before the runner restarted: it goes on from its last model call (src/task/session.ts cutOff) instead of being lost.
 * The job's resume limits (src/runner/resuming.ts) bound how often; past them the job fails, its calls are withdrawn with
 * it, and the next job of the task loses the run.
 */
export async function taskStep(db: Db, now: string, deps?: Partial<CoreDeps>, o: StepOptions = {}): Promise<StepReport> {
  if (!(await coreOn(db))) return OFF;
  const clock = deps?.now ?? wall;
  const log = o.log ?? (() => {});
  const work: { task: Task; run: TaskRun }[] = [];
  let lost = 0;

  // A run whose end was written but not applied (the reducer's event was lost): its end goes to the reducer again.
  for (const run of await endedRunsOfRunningTasks(db, o.taskId !== undefined ? { taskId: o.taskId } : undefined)) {
    if (executing.has(run.id) || !run.end) continue;
    const task = await loadTask(db, run.taskId);
    if (!task) continue;
    await emit(db, endEvent(task, run.id, run.end, run.endedAt ?? clock()));
    lost++;
  }

  for (const run of await liveRuns(db)) {
    if (executing.has(run.id) || (o.taskId !== undefined && run.taskId !== o.taskId)) continue;
    const task = await loadTask(db, run.taskId);
    if (!task) continue;
    const resumed = o.taskId !== undefined && (o.job?.resumes ?? 0) > 0;
    const harness = run.runner === null && HARNESS_KINDS.includes(task.kind) && (o.job?.resumes ?? 0) === 0;
    const goesOn = resumed && run.runner !== null && !HARNESS_KINDS.includes(task.kind);
    if ((harness || goesOn) && task.state === "running") work.push({ task, run });
    else if (await lose(db, task, run, clock(), "the job that ran it ended")) lost++;
  }

  for (const { task, login } of await claimable(db, now, o.taskId)) {
    try {
      const claimed = await claim(db, task, login, clock());
      if (claimed) work.push(claimed);
    } catch (e) {
      log(`task ${task.id} (${task.kind}) on ${itemId(task.item)}: not claimed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  await Promise.all(work.map(async ({ task, run }) => {
    try {
      await execute(db, task, run, deps, clock, log);
    } catch (e) {
      log(`task ${task.id} (${task.kind}) on ${itemId(task.item)}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }));
  return { did: work.length + lost };
}

/**
 * Binds a queued task to a runner in one transaction with the claim's event: the task is running, its run claimed and the
 * item working, or none of it (I2). The workspace slot is checked inside that transaction, as claimable() read it before
 * other task jobs claimed: with none free the task stays queued, and the item is reduced again into its pod wait.
 */
async function claim(db: Db, task: Task, login: string, at: string): Promise<{ task: Task; run: TaskRun } | null> {
  let full = false;
  const run = await db.write(async () => {
    if (!(await workspaceSlotFree(db, task.item, Date.parse(at), task.pushes))) {
      full = true;
      return null;
    }
    if (!(await moveTask(db, task.id, ["queued"], { state: "running", at }))) return null;
    const r = await insertRun(db, { taskId: task.id, try: task.tries + 1, runner: { login, helper: null }, callId: null, workspaceId: null, claimedAt: at });
    await reduceItem(db, { item: task.item, at, kind: "run-claimed", taskId: task.id, runId: r.id, runner: login });
    return r;
  });
  if (full) await recheckItem(db, task.item, at, "recheck");
  if (!run) return null;
  return { task: { ...task, state: "running" }, run };
}

/** Runs one claimed run to its end through the item session and hands its end to the reducer. */
async function execute(db: Db, task: Task, run: TaskRun, deps: Partial<CoreDeps> | undefined, clock: () => string, log: (line: string) => void): Promise<void> {
  executing.add(run.id);
  let end: RunEnd;
  try {
    const g = deps?.gate ?? realGateDeps;
    const session: SessionDeps = { gate: (d, input) => gate(d, input, g), ...(deps?.session ?? realSessionDeps), now: deps?.session?.now ?? clock };
    const kind = deps?.kinds?.[task.kind] ?? KINDS[task.kind];
    end = kind.run ? await kind.run(db, task, run, { session, gate: g }) : await runTask(db, task, run, kind, session);
  } catch (e) {
    // runTask ends every failure itself, except a stop of its job (StoppedError), AutoCraft's own fault (HarnessFault) and a
    // fault before it ran. An own fault (FaultEnd) holds `harness` on health, and the task waits for a deploy of new code
    // (src/runner/core-health.ts releaseFaults), with no backoff and no try.
    const message = e instanceof Error ? e.message : String(e);
    end = e instanceof HarnessFault
      ? { end: "fault", error: `AutoCraft's own fault: ${message}` }
      : { end: "infra", layer: infraLayerOf(e) ?? "runner", error: e instanceof StoppedError ? `the job was stopped: ${message}` : message };
  } finally {
    executing.delete(run.id);
  }
  const at = clock();
  // The run's turns and cost were added turn by turn (noteRun).
  await finish(db, task, run.id, end, at);
  log(`task ${task.id} (${task.kind}) on ${itemId(task.item)}: ${end.end === "infra" ? `infra (${end.layer}): ${end.error}` : end.end === "stopped" ? `stopped (${end.limit}): ${end.error}` : end.end === "fault" ? end.error : end.outcome}`);
}

/**
 * A run whose executor is gone ends as infra on the runner layer; false when it had ended meanwhile. Its last model call is
 * withdrawn when still open, so it holds no Task Runner slot and no workspace the next try needs, and the gate build tasks it
 * left are cancelled: its next try runs the gate again on build tasks of its own.
 */
async function lose(db: Db, task: Task, run: TaskRun, at: string, why: string): Promise<boolean> {
  if (run.callId !== null) await withdrawCall(db, Number(run.callId), `its task's run ended: ${why}`).catch(() => false);
  await cancelGateBuildTasks(db, task).catch((e: unknown) => console.error(`core: gate build tasks of task ${task.id} not cancelled: ${e instanceof Error ? e.message : String(e)}`));
  return await finish(db, task, run.id, { end: "infra", layer: "runner", error: why }, at);
}

/**
 * Ends a run and applies its end to the item in one transaction, so the item is never working without a claimed run (I2).
 * Freshness reads git, so it is read before the transaction, as the reducer does on its own. When the reducer fails, the end
 * is written alone and its event is sent again by the next task step (the ended run of a running task). False when the
 * run had ended.
 */
async function finish(db: Db, task: Task, runId: number, end: RunEnd, at: string): Promise<boolean> {
  const event = endEvent(task, runId, end, at);
  await prefetchFreshness(db, task.item).catch(() => []);
  try {
    return await db.write(async () => {
      if (!(await endRun(db, runId, end, { at }))) return false;
      await reduceItem(db, event);
      return true;
    });
  } catch (e) {
    console.error(`core: event ${event.kind} on ${itemId(task.item)} not applied with its run's end: ${e instanceof Error ? e.message : String(e)}`);
    if (!(await endRun(db, runId, end, { at }))) return false;
    await emit(db, event);
    return true;
  }
}

function endEvent(task: Task, runId: number, end: RunEnd, at: string): ItemEvent {
  return end.end === "infra"
    ? { item: task.item, at, kind: "run-lost", taskId: task.id, runId, layer: end.layer, error: end.error }
    : { item: task.item, at, kind: "run-ended", taskId: task.id, runId };
}

/**
 * The tasks a task job may be due for, read cheaply for the schedule: queued model tasks for which a runner is free, of items
 * that wait for a Task Runner (or work on another task), and read-only ones (a chat) whatever the item waits on, since an item
 * with a goal goes on while its chat runs beside it (src/item/next.ts liveDecision); harness tasks the reducer claimed; and
 * tasks with an open run. The job itself decides (taskStep with its task), so a job queued for a task that cannot run ends
 * having done nothing.
 */
export async function taskWork(db: Db, now: string): Promise<Task[]> {
  const out = new Map<number, Task>();
  for (const { task } of (await routedTasks(db, now)).values()) out.set(task.id, task);
  for (const run of [...(await liveRuns(db)), ...(await endedRunsOfRunningTasks(db))]) {
    if (out.has(run.taskId)) continue;
    const task = await loadTask(db, run.taskId);
    if (task) out.set(task.id, task);
  }
  return [...out.values()];
}

// ---- effects ------------------------------------------------------------------------------------------------------------

/**
 * Sends due effects (src/effects/outbox.ts) through `send`, reads the CI of PRs with a goal that is due (src/item/ci-poll.ts)
 * through `querier`, then runs a merge pass for each repo whose queue a `request-merge` woke, or that has a queue or an active
 * batch (whose CI may have moved), through `merge`. What the merge mechanics did comes back as item events and batch
 * re-checks. A repo whose CI read or merge pass fails is logged and listed on health until that pass succeeds there
 * (src/runner/core-pass-faults.ts); the other repos and the status comments go on.
 */
export async function effectsStep(db: Db, now: string, deps?: Partial<CoreDeps>, o: StepOptions = {}): Promise<StepReport> {
  if (!(await coreOn(db))) return OFF;
  const clock = deps?.now ?? wall;
  // The real sender's writers, installed once in the process that sends (src/effects/writers.ts).
  if (!deps?.send && !effectWritersInstalled()) installEffectWriters(coreWriters());
  const send = deps?.send ?? sendEffect;
  const log = o.log ?? (() => {});
  const woken = new Set<string>();
  // The items an effect or a merge pass touched: their status comments are brought up to date after the pass.
  const touched = new Map<string, ItemKey>();
  const touch = (item: ItemKey) => { if (item.number !== 0) touched.set(itemId(item), item); };
  // A request-merge only wakes the repo's pass; its outcome never reports a refusal (design 3.6).
  const wrapped: EffectSender = async (d, row) => {
    if (row.effect.kind !== "status-comment") touch(row.effect.item);
    if (row.effect.kind !== "request-merge") return await send(d, row);
    woken.add(row.effect.item.repo);
    return { ok: true, result: null };
  };
  // The status comments of the items whose rows changed since the last pass (STATUS_MARK; all candidates on the first pass).
  // A caller that brings its own sender (the simulator, tests) gets no comments.
  let queued = 0;
  const marks = await loadLaneState(db, ["mark"]);
  if (!deps?.send) {
    const since = marks.get(`mark|${STATUS_MARK}|`)?.value || undefined;
    queued += await queueStatusEffects(db, now, since !== undefined ? { changedSince: since } : {});
    await saveLaneState(db, [{ kind: "mark", step: STATUS_MARK, value: now }]);
  }
  const sent = await runOutbox(db, now, { send: wrapped });
  let did = queued + sent.sent + sent.failed + sent.retried;
  const faults = await loadPassFaults(db, marks);
  const passes: { pass: PassKind; repo: string; error: string }[] = [];
  const ran = new Set<PassKind>(["merge"]);
  const querier = deps?.querier !== undefined ? deps.querier : deps?.send ? null : undefined;
  // Below its reserve the read fails as each repo's `ci` fault rather than sleep. GitHub's REST endpoint is asked for an unknown
  // mergeable state only where the reads go to GitHub itself. The merge passes do not wait for it: they read next()'s queue, which
  // a reading reaches only through the reducer's next item job.
  const ciRead = async (): Promise<void> => {
    if (querier === null) return;
    ran.add("ci");
    const read = await readCi(db, () => querier ?? new Client(1000, undefined, { waits: false }), now, log, querier ? null : undefined);
    for (const r of read) if (r.error !== undefined) passes.push({ pass: "ci", repo: r.repo, error: r.error });
    did += read.reduce((n, r) => n + r.read, 0);
  };
  const merge = deps?.merge ?? mergeAdapter;
  const job: MergeJob = o.job ?? { id: 0, resumes: 0 };
  let applied = 0;
  // Each merge event is applied as it happens: a merge-started is written before the merge call it names (I2).
  const apply = async (e: MergeEvent) => {
    applied++;
    touch(e.item);
    await emit(db, { item: e.item, at: clock(), kind: "merge-event", event: e });
  };
  // The repos' passes run side by side (owner, 11-26: no per-repo serialisation), MERGE_PASSES_AT_ONCE at a time, so a slow batch
  // publish or git fetch in one repo does not hold the others; each repo's own lease keeps one pass per repo (src/merge/adapter.ts).
  let stopped: StoppedError | null = null;
  const passOf = async (repo: string): Promise<void> => {
    try {
      const pass = await merge.run(db, repo, job, apply);
      did += pass.events.length + pass.batches.length;
      for (const e of pass.events) touch(e.item);
      await emitPass(db, pass, clock());
    } catch (e) {
      // A stop of the job ends the job once the passes already running are done; any other failure is this repo's alone.
      if (e instanceof StoppedError) { stopped ??= e; return; }
      const error = e instanceof Error ? e.message : String(e);
      log(`merge pass: ${repo}: ${error}`);
      passes.push({ pass: "merge", repo, error });
    }
  };
  const mergePasses = async (): Promise<void> => {
    const repos = await queueRepos(db, woken);
    let nextRepo = 0;
    await Promise.all(Array.from({ length: Math.min(MERGE_PASSES_AT_ONCE, repos.length) }, async () => {
      while (!stopped && nextRepo < repos.length) await passOf(repos[nextRepo++]!);
    }));
  };
  // Both end before the job goes on, also when one fails: a merge pass never outlives its job.
  const [ci, merged] = await Promise.allSettled([ciRead(), mergePasses()]);
  if (stopped) throw stopped;
  for (const r of [ci, merged]) if (r.status === "rejected") throw r.reason;
  await notePasses(db, faults, passes, ran, clock()).catch((e) => log(`pass faults: ${e instanceof Error ? e.message : String(e)}`));
  // Rows the pass itself changed (a batch's members, the cars behind it) and the items it touched.
  await queueStatusEffects(db, clock(), { changedSince: now, items: [...touched.values()] }).catch((e) => log(`status comments: ${e instanceof Error ? e.message : String(e)}`));
  return { did: did + applied };
}

/**
 * Stores the passes that failed, and clears the stored failures of the passes that ran in this job and did not fail on their
 * repo: they succeeded there, or the repo had nothing left for them.
 */
async function notePasses(db: Db, known: Awaited<ReturnType<typeof loadPassFaults>>, failed: readonly { pass: PassKind; repo: string; error: string }[], ran: ReadonlySet<PassKind>, at: string): Promise<void> {
  for (const p of failed) await recordPassFault(db, { pass: p.pass, repo: p.repo, at, error: p.error });
  await clearPassFaults(db, known.filter((f) => ran.has(f.pass) && !failed.some((p) => p.pass === f.pass && p.repo === f.repo)));
}

/** Repos whose merge passes one effects job runs at the same time. */
export const MERGE_PASSES_AT_ONCE = 8;

/** The lane_state mark of the effects step's status-comment pass: the `now` of the last pass. */
const STATUS_MARK = "core_status";

/**
 * The tracked repos a merge pass is due for: those `woken`, and those with a queue or an active batch. Three reads in one wave,
 * whatever the number of repos; each pass reads its repo's queue itself, under the repo's lease.
 */
async function queueRepos(db: Db, woken: ReadonlySet<string>): Promise<string[]> {
  const [tracked, queued, batched] = await db.together(() => Promise.all([loadTrackedRepos(db), mergeQueueRepos(db), activeBatchRepos(db)]));
  const due = new Set([...woken, ...queued, ...batched]);
  return [...tracked.keys()].filter((r) => due.has(r)).sort();
}

/** A merge pass as events: each item's merge event, then each batch's move as a re-check of its members and the cars behind. */
export async function emitPass(db: Db, pass: MergePass, at: string): Promise<void> {
  for (const e of pass.events) await emit(db, { item: e.item, at, kind: "merge-event", event: e });
  for (const b of pass.batches) {
    const keys: RecheckKey[] = [{ kind: "ci", ref: refs.batch(b.batch) }, { kind: "item", ref: refs.batch(b.batch) }];
    if (b.change === "formed") keys.push({ kind: "ci", ref: refs.queue(b.repo) });
    const event: RecheckEvent = { kind: "batch-changed", repo: b.repo, batch: b.batch, change: b.change, at, keys };
    await emit(db, event);
  }
}

/**
 * Whether an effects job is due: effects due now, or, where the schedule asks (`check`), a repo with a merge queue or an active
 * batch, or a PR whose CI read is due. The reads stop at the first that answers.
 */
export async function effectsWork(db: Db, now: string, check: { queues: boolean; ci: boolean }): Promise<boolean> {
  if ((await dueEffects(db, now, 1)).length > 0) return true;
  if (check.queues && (await queueRepos(db, new Set())).length > 0) return true;
  return check.ci && await ciReadWork(db, now);
}

// ---- sweep --------------------------------------------------------------------------------------------------------------

/**
 * The 10-minute sweep (src/item/sweep.ts): a state it changes is a missed event, logged with its wait kind and stored with its
 * broken invariants for the `core` health check.
 */
export async function sweepStep(db: Db, now: string, _deps?: Partial<CoreDeps>, o: StepOptions = {}): Promise<StepReport> {
  if (!(await coreOn(db))) return OFF;
  const r = await sweep(db, now);
  await saveSweepMark(db, {
    at: now, checked: r.checked,
    corrected: r.corrected.map((c) => ({ ref: itemId(c.item), waitKind: c.waitKind })),
    violations: r.violations.map((v) => ({ ref: itemId(v.item), invariant: v.invariant, detail: v.detail })),
  });
  const log = o.log ?? (() => {});
  // The automatic rule's new work: idle PRs that meet it now (a verdict, an opt-in, a switch or a tier changed since).
  const eligible = await emitAutoEligible(db, now).catch((e) => (log(`automatic rule: ${e instanceof Error ? e.message : String(e)}`), 0));
  // Status comments whose state line changed without a row change (CI counts, a runner's state): open started items, and rows
  // changed since their comment's last write that an effects pass missed.
  await queueStatusEffects(db, now, { sweep: true }).catch((e) => log(`status comments: ${e instanceof Error ? e.message : String(e)}`));
  const notices = await queueNotices(db, now).catch((e) => (log(`overdue notices: ${e instanceof Error ? e.message : String(e)}`), 0));
  const sessions = await sweepSessions(db, now).catch((e) => (log(`item sessions: ${e instanceof Error ? e.message : String(e)}`), 0));
  const lost = await answerLostMessages(db, now).catch((e) => (log(`unread messages: ${e instanceof Error ? e.message : String(e)}`), 0));
  for (const c of r.corrected) log(`sweep: ${itemId(c.item)} changed (a missed event${c.waitKind ? `, wait ${c.waitKind}` : ""})`);
  for (const v of r.violations) log(`sweep: ${itemId(v.item)} ${v.invariant}: ${v.detail}`);
  return { did: r.corrected.length + eligible, note: `${r.checked} items checked, ${r.corrected.length} corrected, ${r.violations.length} invariant faults, ${eligible} taken up by the automatic rule, ${notices} overdue notices, ${sessions} item sessions ended, ${lost} lost readings answered` };
}

/** A message's reading has this long to reply before the sweep looks at it (src/commands/request.ts readMessage). */
const LOST_READING_MS = 10 * 60_000;
/** How far back the sweep looks for messages without a reply. */
const LOST_READING_WINDOW_MS = 24 * 60 * 60_000;

/**
 * Answers the messages whose reading was lost, so none waits for a reply forever: no reply and no live `read` job (the job
 * ended without one, or was never queued). A message whose job is queued or running is a pending reading and is left to it.
 */
async function answerLostMessages(db: Db, now: string): Promise<number> {
  const at = Date.parse(now);
  const unreplied = await unrepliedMessages(db, { since: new Date(at - LOST_READING_WINDOW_MS).toISOString(), before: new Date(at - LOST_READING_MS).toISOString() });
  if (!unreplied.length) return 0;
  const pending = new Set((await loadLiveJobs(db)).filter((j) => j.step === READ_STEP).map((j) => readingOfParams(j.params)));
  const lost = unreplied.filter((m) => !pending.has(m.key));
  if (!lost.length) return 0;
  // The reading may have applied the message before it stopped: then the reply says what ran, else nothing is claimed either way.
  const text = (ran: string | null): string => ran
    ? t("AutoCraft lost track of this message after it ran: {line}", { line: ran })
    : t("AutoCraft lost track of this message; check the history before sending it again.");
  await emit(db, ...lost.map((m): ItemEvent => ({ item: m.item, at: now, key: `reply:${m.key}`, kind: "reply", to: m.key, text: text(m.ran) })));
  return lost.length;
}

/** The message key a `read` job's params name, or null. */
function readingOfParams(params: string): string | null {
  try {
    const m = (JSON.parse(params) as { message?: unknown }).message;
    return typeof m === "string" ? `${MESSAGE_PREFIX}${m}` : null;
  } catch {
    return null;
  }
}

/** Queues the overdue notices of waiting items (src/item/notices.ts); a notice already queued under its key is not added again. */
async function queueNotices(db: Db, now: string): Promise<number> {
  const rows: ItemRow[] = [];
  let after: ItemKey | undefined;
  for (;;) {
    const page = await itemsInStates(db, ["waiting"], { after, limit: 500 });
    rows.push(...(await loadItemRows(db, page)).values());
    if (page.length < 500) break;
    after = page[page.length - 1];
  }
  const effects = overdueNotices(rows, now);
  if (!effects.length) return 0;
  return (await db.write(() => insertEffects(db, effects, now))).length;
}
