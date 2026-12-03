// `autocraft-server runner serve`: the only process that runs pipeline steps. It
// polls the jobs table, runs each job in a worker process of its pool beside other
// jobs (src/runner/pool.ts, for the steps the setting `runner_pool_steps` names) or
// in a process of its own (`autocraft runner exec <id>`, its own process group),
// each with output to a per-job log file, stops jobs whose cancel was requested, runs the autopilot (queues jobs while the
// pipeline switch is on) and puts jobs that a stop or an earlier runner left
// unfinished back in the queue to resume (src/runner/resuming.ts).
import { copyLogs, JobLogCopy, pruneJobLogs } from "./job-log.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, statSync, closeSync, mkdirSync, openSync, readFileSync, utimesSync } from "node:fs";
import { homedir } from "node:os";
import { niceChild } from "./nice.ts";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dbEnv, dbLockName, dbTarget } from "../db/open.ts";
import { scheduleCore } from "./core-schedule.ts";
import { applyProposals, AUTOPILOT_USER, failureDelayMs, isEnabled, KEY_ENABLED, loadPlanDue, planDue, type Detected } from "./autopilot.ts";
import { pruneRuns } from "../agents/runs.ts";
import { pruneJevUnsure } from "../agents/step.ts";
import { pruneTasks, reapLost } from "../build/tasks.ts";
import { wakeWaiters } from "../data/build/index.ts";
import { loadStaleTasks, pruneCiRuns } from "../data/build/index.ts";
import { freshConfig, pruneWebErrors, SETTINGS } from "../data/control/index.ts";
import { pruneBench } from "../nightly/index.ts";
import { drainCommands, pruneCommands } from "../github/commands.ts";
import { checkPendingUpdate } from "../build/worker-update.ts";
import { now, pruneJobs, scrub } from "./jobs.ts";
import { endJob, noteStopped, noteStopping, recoverJobs } from "./lifecycle.ts";
import { OffThread } from "./offthread.ts";
import { rootSection, section } from "../loop-sections.ts";
import { laneOf, loadSteps, modelsOf, usesClaude, type Params, type StepDef } from "./steps.ts";
import { jobBlock, STEP_PARALLEL_KEY, wantOf } from "./concurrency.ts";
import { queueRoomPass } from "../agents/call.ts";
import { TRY_STEP } from "../build/workspace-session.ts";
import { pruneWorkspaceImages } from "../build/workspace-relay.ts";
import { noTakerFor } from "../remote/takers.ts";
import { JOB_DEADLINE_ENV, RUNNER_FAILING_MS, stepDeadlineMin, stepNoProgressMin, type DeadlineLimits } from "./deadlines.ts";
import { envVar } from "../env.ts";
import { REMOTE_WAIT_CAP_MS } from "../remote/calls.ts";
import { CALLER_STALE_MS, roomState, type JobCalls, type RoomState } from "../remote/room.ts";
import { readScale, SCALE_EVERY_MS, SCALE_MARK } from "./scale.ts";
import { CAPACITY_EVERY_MS, capacityText, readJobCapacity, type JobCapacity } from "./capacity.ts";
import { admission, admissionIdle, admit, admitted, roomGated, stalledTaskJobs, startRooms, taskCounts, type AdmissionMode } from "./admission.ts";
import { readIdle, type AdmissionIdle } from "../sched/idle-read.ts";
import type { IdleReading } from "../sched/idle.ts";
import { pendingPodAges } from "../build/launcher.ts";

/** A scale mark carries the last idle-while-waiting reading only while it is at most this old. */
const IDLE_KEEP_MS = 2 * SCALE_EVERY_MS;
import { wakeDueJobs } from "./park.ts";
import { jobsWithLeasedCalls } from "../data/runners/index.ts";
import { toolHostMode } from "../build/workspace-host.ts";
import { claimJob, failQueued, loadLiveJobs, loadRunnerTick, markDeadlineStops, saveLaneState, setPids, taskJobItems, type LogCursor, type QueuedJob, type RunningState } from "../data/jobs/index.ts";
import { AUTO_RULE } from "../item/contract.ts";
import { loadSyncState, hasSyncRequests } from "../data/mirror/index.ts";
import { exclusive } from "../async-seq.ts";
import { refreshReadIdentity } from "../github/read.ts";
import type { Db } from "../db/index.ts";
import { forwardListens, forwardsListens, LISTEN_VIA_ENV } from "../db/ipc-listener.ts";
import { WorkerPool, type PoolEnd } from "./pool.ts";
import { parsePoolSteps, pooledStep } from "./pool-steps.ts";

export const logsDir = (): string => envVar("RUNNER_LOGS") ?? join(homedir(), ".cache/autocraft-logs/jobs");

export function runnerLockPath(): string {
  const dir = envVar("LOCK_DIR") ?? join(homedir(), ".cache/autocraft-logs");
  return join(dir, `runner-${dbLockName()}.lock`);
}

/** The lane_state mark the runner writes on every tick. */
export const HEARTBEAT_MARK = "heartbeat";
/** The worst failure of the runner's parts as JSON TickFailure, written with the heartbeat; "" while none fails. */
export const TICK_FAILURE_MARK = "tick_failure";
/** How often queued webhook items are read again from GitHub. */
export const WEBHOOK_DRAIN_MS = 5_000;
/** How long one webhook drain reads items from GitHub at most, and how many rows it takes at most. */
const WEBHOOK_BUDGET_MS = 20_000;
const WEBHOOK_ROWS = 100;
/** How often the runner checks for a repo due for its daily reconcile. */
export const RECONCILE_CHECK_MS = 5 * 60_000;
/** How often AutoCraft CI's pass runs (src/autoci); the module's CI_EVERY_MS, kept here so the tick does not load it. */
const CI_EVERY_MS = 15_000;
const CLI = fileURLToPath(new URL("../cli.ts", import.meta.url));

/**
 * The most job processes at once (the ceiling of the capacity-based cap, src/runner/capacity.ts): the database connection budget
 * of src/db/postgres.ts. A job that calls Claude also waits for room in the model queue (see startJobs).
 */
export const DEFAULT_MAX_JOBS = 32;
/** How often the runner looks for the item core's due jobs. */
export const CORE_EVERY_MS = 5_000;
/** How often the tick wakes parked jobs whose time has come (src/runner/park.ts). */
const WAKE_EVERY_MS = 5_000;
/** The job capacity mark: the cap startJobs keeps and where it comes from (JSON JobCapacity). */
export const JOB_CAPACITY_MARK = "job_capacity";
/** A Claude job started this recently that has no call queued or leased yet is still preparing its call: it takes room the queue does not show yet. */
const PREPARING_MS = 90_000;

export type RunnerOptions = {
  db: Db;
  /** Database the children and worker threads open (a SQLite path or a postgres:// URL); default `dbTarget()`. */
  dbTarget?: string;
  logs?: string;
  /** Most job processes running at once: the ceiling of the capacity-based cap. */
  maxJobs?: number;
  /** Time a job gets to stop after SIGTERM before SIGKILL. */
  killAfterMs?: number;
  lockFile?: string;
  log?: (line: string) => void;
  /** The planner's detection pass (default: a worker thread on its own connection to `dbTarget`). Tests pass a fake. */
  detect?: (nowMs: number) => Promise<Detected>;
  /** Longest run of a job of a step in minutes, given the job's `limit` param (default: stepDeadlineMin). Tests pass a short one. */
  maxMin?: (step: string, items?: number, limits?: DeadlineLimits) => number;
  /** Minutes a job may show no progress, by step (default: stepNoProgressMin). */
  noProgressMin?: (step: string, limits?: DeadlineLimits) => number;
  /** How long past its deadline a job may finish its current item before the runner stops its process (default 10 minutes). */
  graceMs?: number;
  /** Worker processes of the pool (default poolSize: AUTOCRAFT_RUNNER_WORKERS, or by CPUs). */
  workers?: number;
};

/** A running job's process: its own (`runner exec`), or a worker of the pool. `term` stops it as SIGTERM did; `kill` ends it now. */
type JobProc = { pid: number | undefined; pooled: boolean; term(): void; kill(): void };

type Running = { proc: JobProc; termAt: number | null; exited: Promise<void>; startedAt: number; deadlineMin: number; logPath: string; logCopy: JobLogCopy; /** When the job was told to finish its current item and stop. */ flaggedAt: number | null; noProgressMin: number; /** Why it was told to stop. */ stopMsg: string | null; /** Time in which a user-local call of the job waited for a helper, summed over the checks that saw one waiting. */ remoteWaitMs: number; remoteSeen: { at: number; queued: boolean } | null };

/** One cursor across a job's runs. Each final copy has its own mark, so an older attempt cannot clear a newer one. */
type OwnedLog = { copy: JobLogCopy; pending: object | null };

/** The error of a job the runner stopped for running past its step's limit. */
export const deadlineError = (min: number): string => `stopped: ran past ${min} min`;
export const noProgressError = (min: number): string => `stopped: no progress for ${min} min`;

/** True when `pid` is alive and is the process of job `id`, or a worker process of a runner's pool (it ran the job). */
function isJobProcess(pid: number, id: number): boolean {
  try {
    const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ");
    return cmd.includes(`runner exec ${id}`) || / runner worker \d+ ?$/.test(cmd);
  } catch {
    return false;
  }
}

/** An error as the health check shows it: one scrubbed line. */
const errorText = (e: unknown): string => scrub(((e as Error)?.message ?? String(e)).replace(/\s+/g, " ").trim()).slice(0, 200);

function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // already gone
  }
}

/** The `number` param of a job (a security finding), or null. */
function numberOfParams(params: string): number | null {
  try { const n = (JSON.parse(params) as { number?: unknown }).number; return typeof n === "number" ? n : null; } catch { return null; }
}

/** The `task` param of a core task job (src/runner/core-schedule.ts), or null. */
function taskOfParams(params: string): number | null {
  try { const n = (JSON.parse(params) as { task?: unknown }).task; return typeof n === "number" ? n : null; } catch { return null; }
}

/** The calls a job makes as the start test reads them: its repo and step, and the item a lane job works on (its `number`). */
export function jobCalls(step: string, repo: string | null, params: string): JobCalls {
  const number = repo && laneOf(params) ? numberOfParams(params) : null;
  return { step, ...(repo && { repos: [repo] }), ...(repo && number !== null && { refs: [{ repo, number }] }) };
}

type TickReads = Awaited<ReturnType<Runner["load"]>>;

/**
 * Since when a part of the runner's work has failed each time it ran, and its latest error: `fail` for a pass's reads, its
 * cancels or the pass itself, `warn` for any other part.
 */
export type TickFailure = { since: string; state: "warn" | "fail"; error: string };

/** The part that reads a pass's one wave; when it fails, the parts read one by one. */
const READS = "the pass's reads, now made one by one";

export class Runner {
  readonly db: Db;
  readonly running = new Map<number, Running>();
  /** Ended jobs whose end could not be recorded: every tick records them again, so their rows reach a final state. */
  private readonly unrecorded = new Map<number, PoolEnd>();
  /** Final copies survive their job; queued and parked jobs keep the same cursor when they resume. */
  private readonly logOwners = new Map<number, OwnedLog>();
  /** The worker pool, once a job ran in it. */
  private pool: WorkerPool | null = null;
  private stopping = false;
  private webhookAt = 0;
  private webhooking: Promise<void> | null = null;
  private webhookClient: import("../mirror.ts").Client | null = null;
  private reconcileAt = 0;
  private reconciling: Promise<void> | null = null;
  private ciAt = 0;
  private ciRunning: Promise<void> | null = null;
  private reconcileClient: import("../mirror.ts").Client | null = null;
  private planning: Promise<void> | null = null;
  private detected: Detected | null = null;
  /** The parts that failed when they last ran (not every part runs on every pass), and what is stored of them (undefined: what an earlier runner left). */
  private readonly failing = new Map<string, TickFailure>();
  private storedFailure: string | undefined;
  /** Jobs were queued at the last look: the next tick reads the model queue's room with the rest. */
  private jobsWaited = false;
  /** The job cap startJobs keeps (src/runner/capacity.ts), when it was read, and the text last stored in the mark. */
  private capacity: { at: number; c: JobCapacity } | null = null;
  private storedCapacity = "";
  /** When the scale mark was last read, and since when too many sessions wait for the writer lock (src/runner/scale.ts). */
  private scaleAt = 0;
  private scaleHighSince: string | null = null;
  /** Task admission as the last start read read it, and the task runs in flight the last start pass found stalled (src/runner/admission.ts). */
  private admitCfg: { mode: AdmissionMode; limit: number } | null = null;
  private stalled = 0;
  /**
   * The idle-while-waiting check (src/sched/idle.ts): task admission's part from the last start pass, the last reading (null after
   * a failed one, so no `since` carries across it), and the reading in flight. It runs beside the passes and never holds one up;
   * each scale mark stores the last reading.
   */
  private admissionIdle: AdmissionIdle | null = null;
  private idleLast: IdleReading | null = null;
  private idleRun: Promise<void> | null = null;
  /** Planner passes that failed in a row (their detection, or queueing what it found), and when the planner runs again for it. */
  private planRetry: { times: number; at: number } | null = null;
  private readonly planThread: OffThread;
  private readonly o: Required<Omit<RunnerOptions, "db" | "lockFile" | "detect" | "maxMin" | "graceMs" | "noProgressMin" | "workers">> & { lockFile: string | null; workers?: number };
  private readonly detect: (nowMs: number) => Promise<Detected>;
  private readonly maxMin: (step: string, items?: number, limits?: DeadlineLimits) => number;
  private readonly graceMs: number;
  private readonly noProgressMin: (step: string, limits?: DeadlineLimits) => number;

  constructor(opts: RunnerOptions) {
    this.db = opts.db;
    this.o = {
      dbTarget: opts.dbTarget ?? dbTarget(), logs: opts.logs ?? logsDir(), maxJobs: opts.maxJobs ?? DEFAULT_MAX_JOBS, killAfterMs: opts.killAfterMs ?? 10_000,
      lockFile: opts.lockFile ?? null, log: opts.log ?? ((l) => console.log(l)), ...(opts.workers !== undefined && { workers: opts.workers }),
    };
    mkdirSync(this.o.logs, { recursive: true });
    this.planThread = new OffThread(this.o.dbTarget);
    this.detect = opts.detect ?? ((t) => this.planThread.plan(t));
    this.maxMin = opts.maxMin ?? stepDeadlineMin;
    this.graceMs = opts.graceMs ?? 600_000;
    this.noProgressMin = opts.noProgressMin ?? stepNoProgressMin;
  }

  /**
   * Jobs left `running` belong to a runner that is gone: what is left of their processes is stopped and each job resumes
   * (resumeJob), or ends cancelled (a cancel was asked) or failed (it may not resume). The remote calls and agent runs of
   * resuming jobs and of open task runs stay; other calls of jobs, model-queue waits and work leases of the gone runner end.
   */
  async recover(): Promise<number> {
    return await recoverJobs(this.db, {
      skip: (id) => this.running.has(id),
      stop: (r) => {
        if (!r.pid || !isJobProcess(r.pid, r.id)) return;
        killGroup(r.pid, "SIGKILL");
        // A command-line run's process leads no group of its own.
        try { process.kill(r.pid, "SIGKILL"); } catch { /* gone with its group */ }
      },
      log: this.o.log,
    });
  }

  /**
   * One pass: heartbeat, cancels, autopilot, new jobs. Everything it decides on is read in one wave; a part that changed
   * something (a job's end recorded, proposals applied) makes the parts after it read again, and so does a wave that failed:
   * one broken read then stops its own part only. The heartbeat and the jobs' new log lines are written beside it: it ends
   * once they have landed. The heartbeat carries how the parts fail since the passes before it, for the health check.
   */
  async tick(): Promise<void> {
    const worst = this.worstFailure(), failure = worst ? JSON.stringify(worst) : "";
    // Writes are awaited at the end of the pass, so each handles its own failure: a promise that rejects before that would end the process.
    const beside = [saveLaneState(this.db, [{ kind: "mark", step: HEARTBEAT_MARK, value: now() }, ...(failure !== this.storedFailure ? [{ kind: "mark" as const, step: TICK_FAILURE_MARK, value: failure }] : [])])
      .then(() => { this.storedFailure = failure; }, (e) => this.o.log(`runner: heartbeat not stored: ${(e as Error)?.message ?? String(e)}`))];
    if (Date.now() - this.scaleAt >= SCALE_EVERY_MS) {
      this.scaleAt = Date.now();
      beside.push(section("scale", () => this.storeScale()));
    }
    try {
      await section("pipeline", () => this.pass(beside));
      this.passed("pass");
    } catch (e) {
      this.noteFailure("pass", e, "fail");
      throw e;
    } finally {
      await Promise.all(beside);
    }
  }

  /** Reads and stores the scale mark; a failure counts as the part's, and never fails the pass. */
  private async storeScale(): Promise<void> {
    try {
      // The settings as the last start read read them, the capacity as the last start pass read it (the ceiling before any).
      const c = this.admitCfg;
      const a = c && admission(c.mode, c.limit, this.capacity?.c.max ?? this.o.maxJobs, this.o.maxJobs, { inFlight: 0, all: 0 });
      const nowMs = Date.now();
      this.idleRun ??= readIdle(this.db, { nowMs, prev: this.idleLast, admission: this.admissionIdle, pendingPods: pendingPodAges(nowMs) }).then((r) => {
        this.idleLast = r;
        this.passed("idle-while-waiting reading");
      }, (e: unknown) => {
        this.idleLast = null;
        this.fault("idle-while-waiting reading", e);
      }).finally(() => { this.idleRun = null; });
      const m = await readScale(this.db, new Map([...this.running].map(([id, r]) => [id, r.proc.pid])), this.scaleHighSince, nowMs,
        a ? { mode: a.mode, limit: a.limit, activeCap: a.activeCap, stalled: this.stalled } : undefined);
      this.scaleHighSince = m.waitersHighSince;
      // The last reading, while it is recent: one still in flight leaves the one before it.
      const idle = this.idleLast && nowMs - Date.parse(this.idleLast.at) <= IDLE_KEEP_MS ? this.idleLast : null;
      await saveLaneState(this.db, [{ kind: "mark", step: SCALE_MARK, value: JSON.stringify(idle ? { ...m, idle } : m) }]);
      this.passed("scale reading");
    } catch (e) {
      this.fault("scale reading", e);
    }
  }

  /** The failure the health check shows: of those that have lasted, else of all, a `fail` before a `warn`, then the oldest. */
  private worstFailure(): TickFailure | null {
    const t = Date.now();
    const rank = (f: TickFailure): number => (t - Date.parse(f.since) >= RUNNER_FAILING_MS ? 2 : 0) + (f.state === "fail" ? 1 : 0);
    return [...this.failing.values()].sort((a, b) => rank(b) - rank(a) || Date.parse(a.since) - Date.parse(b.since))[0] ?? null;
  }

  private async pass(beside: Promise<void>[]): Promise<void> {
    if (this.o.lockFile) {
      try {
        utimesSync(this.o.lockFile, new Date(), new Date());
      } catch {
        // removed under us; the next start notices
      }
    }
    const read = await section("reads", () => this.load());
    const { wave } = read;
    try {
      if (wave) {
        await section("running", async () => {
          await this.checkRunning(wave.jobs.running);
          this.pool?.check();
          // Workspace tool calls are served by the pool's workers, never by the runner: one runs while they host.
          if ((await toolHostMode(this.db)) === "pool") this.workerPool().host();
        });
        beside.push(this.copyRunningLogs());
      } else await section("cancels", () => this.cancels());
      this.passed("cancels");
    } catch (e) { this.fault("cancels", e, "fail"); }
    if (await section("ends", () => this.recordEnds())) read.stale = true;
    if (this.stopping) return;
    try {
      const lost = await section("build-tasks", () => reapLost(this.db, read.at, wave?.staleTasks));
      // A build task another process ended has no NOTIFY on SQLite: the gate's waiters read their tasks again each tick.
      wakeWaiters();
      if (lost) {
        read.stale = true;
        this.o.log(`${lost} build tasks lost their worker`);
      }
      this.passed("build tasks");
    } catch (e) { this.fault("build tasks", e); }
    try {
      const hooks = wave ? wave.webhooks : read.webhooksDue ? await this.webhookWork() : null;
      if (hooks !== null) {
        this.passed("webhooks");
        this.webhookTick(hooks);
      }
    } catch (e) { this.fault("webhooks", e); }
    this.reconcileTick();
    this.ciTick();
    await section("prune", () => this.pruneTick());
    this.workerUpdateTick();
    await section("plan-apply", () => this.autopilot(read));
    await section("core", () => this.coreTick(read));
    if (await section("parked", () => this.wakeParked(read))) read.stale = true;
    await section("start", () => this.startJobs(read));
  }

  private wokeAt = 0;

  /**
   * Wakes the parked jobs whose `wake_at` has come (src/runner/park.ts), every WAKE_EVERY_MS; true when it woke one. Nothing to do
   * when the tick's reading of the live jobs has no parked job due.
   */
  private async wakeParked(read: TickReads): Promise<boolean> {
    if (Date.now() - this.wokeAt < WAKE_EVERY_MS) return false;
    const now = new Date().toISOString();
    if (!read.stale && read.wave && !read.wave.live.some((j) => j.state === "waiting" && j.wake_at != null && j.wake_at <= now)) return false;
    this.wokeAt = Date.now();
    try {
      const ids = await wakeDueJobs(this.db);
      this.passed("parked jobs");
      if (ids.length) this.o.log(`runner: woke parked jobs at their time: ${ids.join(", ")}`);
      return ids.length > 0;
    } catch (e) {
      this.fault("parked jobs", e);
      return false;
    }
  }

  private coreAt = 0;

  /** The item core's jobs (src/runner/core-schedule.ts), looked for every CORE_EVERY_MS; nothing while core_v2 is off. */
  private async coreTick(read: TickReads): Promise<void> {
    const t = Date.now();
    if (t - this.coreAt < CORE_EVERY_MS) return;
    this.coreAt = t;
    try {
      const n = await scheduleCore(this.db, t);
      if (n) read.stale = true;
      this.passed("core");
    } catch (e) { this.fault("core", e); }
  }

  /** The part ran and did not fail. */
  private passed(part: string): void {
    this.failing.delete(part);
  }

  private noteFailure(part: string, e: unknown, state: TickFailure["state"]): void {
    this.failing.set(part, { since: this.failing.get(part)?.since ?? now(), state, error: `${part}: ${errorText(e)}` });
  }

  /** Logs the failure of a part of the pass; the pass goes on, and the part counts as failing until it runs through (TickFailure). */
  private fault(part: string, e: unknown, state: TickFailure["state"] = "warn"): void {
    this.noteFailure(part, e, state);
    this.o.log(`${part}: ${(e as Error)?.message ?? String(e)}`);
  }

  /**
   * What a tick reads, in one wave. `stale`: a part of the tick wrote since, so what follows it reads again. `wave` is null
   * when the wave failed (on Postgres one broken read fails all of them): every part then reads its own, as after a write.
   */
  private async load() {
    const db = this.db, at = Date.now();
    const webhooksDue = !this.webhooking && at - this.webhookAt >= WEBHOOK_DRAIN_MS;
    if (webhooksDue) this.webhookAt = at;
    try {
      const [start, staleTasks, seqs, plan, webhooks] = await db.together(() => Promise.all([
        this.loadStart(at), loadStaleTasks(db, at), db.seqs(), this.planning ? null : loadPlanDue(db, at),
        webhooksDue ? this.webhookWork() : null,
        refreshReadIdentity(db).catch((e: unknown) => this.o.log(`GitHub identity not refreshed: ${(e as Error).message}`)),
      ]));
      this.passed(READS);
      return { at, wave: { ...start, staleTasks, seqs, plan, webhooks }, webhooksDue, stale: false };
    } catch (e) {
      this.fault(READS, e, "fail");
      return { at, wave: null, webhooksDue, stale: true };
    }
  }

  /** Webhook re-reads are due. */
  private async webhookWork(): Promise<boolean> {
    return await hasSyncRequests(this.db);
  }

  /** What startJobs reads: the jobs, the switch and the cap, and (when jobs waited at the last tick, so some likely wait now) the model queue's room. */
  private async loadStart(at: number) {
    const db = this.db;
    const [jobs, live, cfg, room] = await db.together(() => Promise.all([
      loadRunnerTick(db, at, CALLER_STALE_MS), loadLiveJobs(db), freshConfig(db, [KEY_ENABLED, STEP_PARALLEL_KEY, SETTINGS.sessionCapMinutes.name, SETTINGS.runnerPoolSteps.name, SETTINGS.taskAdmission.name, SETTINGS.taskAdmissionLimit.name]), this.jobsWaited ? roomState(db, at) : undefined,
    ]));
    this.admitCfg = { mode: cfg.taskAdmission, limit: cfg.taskAdmissionLimit };
    return { jobs, live, on: cfg.pipelineEnabled, draining: cfg.pipelineDraining, cap: cfg.stepParallel, room, limits: { sessionCapMinutes: cfg.sessionCapMinutes } satisfies DeadlineLimits, poolSteps: parsePoolSteps(cfg.runnerPoolSteps), admit: this.admitCfg };
  }

  /**
   * Reads the items GitHub App webhooks named again from GitHub, then carries out the commands in comments (each drain reads its
   * own rows and stops at once when none wait), off the tick, for at most WEBHOOK_BUDGET_MS of reads. It runs beside a sync run:
   * both write an item under its item domain (writePage), so a webhook's item never waits for the poll. The poll covers any that fail.
   */
  private webhookTick(requests: boolean): void {
    this.webhooking = rootSection("webhooks", async () => {
      const { Client, SYNC_RESERVE } = await import("../mirror.ts");
      const c = this.webhookClient = await this.seedRate(this.webhookClient ?? new Client(SYNC_RESERVE));
      if (requests) {
        const { drainSyncRequests } = await import("../github/webhooks.ts");
        const n = await section("reads", () => drainSyncRequests(this.db, c, { limit: WEBHOOK_ROWS, budgetMs: WEBHOOK_BUDGET_MS, log: this.o.log }));
        if (n) this.o.log(`webhooks: read ${n} items again`);
      }
      // Commands in comments after the re-reads, so the item is read at its current head.
      const k = await section("commands", () => drainCommands(this.db, { querier: c, log: this.o.log }));
      if (k) this.o.log(`webhooks: carried out ${k} commands from comments`);
    }).catch((e) => this.o.log(`webhooks: ${(e as Error).message}`)).finally(() => (this.webhooking = null));
  }

  /**
   * Seeds a client the runner keeps for its life with the last sync's rate reading, so the reserve holds from its first read.
   * Below the reserve nothing is read until the limit resets; the sync's reading is newer than ours when it is the later one.
   */
  private async seedRate(c: import("../mirror.ts").Client): Promise<import("../mirror.ts").Client> {
    const state = await loadSyncState(this.db);
    const seen = state.rate_remaining ?? NaN;
    const reset = Date.parse(state.rate_reset_at ?? "");
    if (Number.isFinite(seen) && Number.isFinite(reset) && reset > Date.now()) {
      c.remaining = c.remaining === null ? seen : Math.min(c.remaining, seen);
      c.resetAt = new Date(reset);
    } else if (c.resetAt && c.resetAt.getTime() <= Date.now()) {
      c.remaining = null;
      c.resetAt = null;
    }
    return c;
  }

  /**
   * AutoCraft CI's pass (src/autoci): runs, supersedes and reports the CI that AutoCraft runs for repos whose setting `ci` asks for
   * it, off the tick, one pass at a time, every CI_EVERY_MS. It is the repos' CI, not pipeline work, so it runs with the pipeline off too.
   */
  private ciTick(): void {
    if (this.ciRunning || this.stopping || Date.now() - this.ciAt < CI_EVERY_MS) return;
    this.ciAt = Date.now();
    this.ciRunning = rootSection("ci", async () => {
      const { ciPass } = await import("../autoci/index.ts");
      await ciPass(this.db, { log: this.o.log });
      this.passed("autocraft ci");
    }).catch((e) => this.fault("autocraft ci", e)).finally(() => (this.ciRunning = null));
  }

  /**
   * The daily reconcile of one tracked repo (mirror.ts reconcileNext), off the tick, one at a time. Its reads give way to
   * the minute sync and a full re-sync: before each one it waits while either holds its lock, and it keeps the sync's reserve.
   * Sync is not pipeline work, so this runs with the pipeline off too.
   */
  private reconcileTick(): void {
    if (this.reconciling || Date.now() - this.reconcileAt < RECONCILE_CHECK_MS) return;
    this.reconcileAt = Date.now();
    this.reconciling = rootSection("reconcile", async () => {
      const { lockHeld, lockPath, fullLockPath, lowPriority, reconcileNext, Client, SYNC_RESERVE } = await import("../mirror.ts");
      const c = this.reconcileClient = await this.seedRate(this.reconcileClient ?? new Client(SYNC_RESERVE));
      const busy = (): boolean => lockHeld(lockPath()) || lockHeld(fullLockPath());
      await reconcileNext(this.db, lowPriority(c, { busy, minRemaining: SYNC_RESERVE }), new Date(), this.o.log);
    }).catch((e) => this.o.log(`reconcile: ${(e as Error).message}`)).finally(() => (this.reconciling = null));
  }

  /**
   * The planner. Detection reads a lot and runs off the loop, at most one pass at a time; the
   * tick queues what it found, so a slow detection never delays the heartbeat or cancels.
   */
  private async autopilot(read: TickReads): Promise<void> {
    const found = this.detected;
    this.detected = null;
    if (found) {
      read.stale = true;
      for (const l of found.logs) this.o.log(l);
      try {
        // Detection read the database a moment ago; the switch may have been turned off since.
        if (await isEnabled(this.db)) {
          await applyProposals(this.db, found.proposals, { log: this.o.log, wakeAt: found.wakeAt ?? null, ...(found.status ? { status: found.status } : {}) });
        }
        this.planRetry = null;
        this.passed("autopilot");
      } catch (e) { this.planFault("autopilot", e); }
    }
    // What a part reads while nothing wrote since the wave.
    const wave = (): TickReads["wave"] => (read.stale ? null : read.wave);
    if (this.planning) return;
    try {
      const due = await planDue(this.db, read.at, wave()?.plan ?? undefined);
      this.passed("planner reads");
      if (!due && (!this.planRetry || read.at < this.planRetry.at)) return;
    } catch (e) {
      this.fault("planner reads", e);
      return;
    }
    this.planning = this.detect(Date.now())
      .then((d) => { this.detected = d; this.passed("planner"); }, (e) => this.planFault("planner", e))
      .finally(() => (this.planning = null));
  }

  /** A failed planner pass runs again by itself: planDue moved its marks before it ran. */
  private planFault(part: "planner" | "autopilot", e: unknown): void {
    this.fault(part, e);
    const times = (this.planRetry?.times ?? 0) + 1;
    // None after the first failure, then 1 minute, then 2.
    this.planRetry = { times, at: Date.now() + (times < 2 ? 0 : Math.min(2 * 60_000, failureDelayMs(times - 1))) };
  }

  private updateAt = 0;
  private updating = false;

  /** About once a minute, runs the sandbox worker update that a deploy left pending once its tasks have finished. */
  private workerUpdateTick(): void {
    if (this.updating || Date.now() - this.updateAt < 60_000) return;
    this.updateAt = Date.now();
    this.updating = true;
    void rootSection("worker-update", () => checkPendingUpdate(this.db, undefined, this.o.log))
      .catch((e) => this.o.log(`worker update: ${(e as Error).message}`))
      .finally(() => (this.updating = false));
  }

  private pruneAt = 0;

  /** Prunes old jobs, logs, agent data and browser error reports hourly. */
  private async pruneTick(): Promise<void> {
    const t = Date.now();
    if (t - this.pruneAt >= 3600_000) {
      this.pruneAt = t;
      try {
        await pruneJobs(this.db, t);
      } catch (e) {
        this.o.log(`prune jobs: ${(e as Error).message}`);
      }
      try {
        await pruneJobLogs(this.db, t);
      } catch (e) {
        this.o.log(`prune job logs: ${(e as Error).message}`);
      }
      try {
        await pruneTasks(this.db, t);
      } catch (e) {
        this.o.log(`prune build tasks: ${(e as Error).message}`);
      }
      try {
        await pruneCiRuns(this.db, t);
      } catch (e) {
        this.o.log(`prune AutoCraft CI runs: ${(e as Error).message}`);
      }
      try {
        await pruneWorkspaceImages(this.db, t);
      } catch (e) {
        this.o.log(`prune workspace images: ${(e as Error).message}`);
      }
      try {
        await pruneBench(this.db, t);
      } catch (e) {
        this.o.log(`prune nightly bench: ${(e as Error).message}`);
      }
      try {
        await pruneRuns(this.db, t);
      } catch (e) {
        this.o.log(`prune agent runs: ${(e as Error).message}`);
      }
      try {
        await pruneJevUnsure(this.db, t);
      } catch (e) {
        this.o.log(`prune kept Jev answers: ${(e as Error).message}`);
      }
      try {
        await pruneCommands(this.db, t);
      } catch (e) {
        this.o.log(`prune github commands: ${(e as Error).message}`);
      }
      try {
        await pruneWebErrors(this.db, t);
      } catch (e) {
        this.o.log(`prune web errors: ${(e as Error).message}`);
      }
    }
  }

  /** The cancels and deadlines alone, while the runner stops. */
  private async cancels(): Promise<void> {
    if (this.running.size) await this.checkRunning((await loadRunnerTick(this.db, Date.now(), CALLER_STALE_MS)).running);
    this.pool?.check();
    await this.copyRunningLogs();
  }

  /** Running logs in one write, plus each ended job's pending final copy. Pending copies hold no process slot. */
  private async copyRunningLogs(): Promise<void> {
    await section("logs", () => Promise.all([
      copyLogs(this.db, [...this.running.values()].map((r) => r.logCopy)).catch((e: Error) => this.o.log(`job logs not stored: ${e.message}`)),
      ...[...this.logOwners].filter(([id, owner]) => owner.pending && !this.running.has(id)).map(([id, owner]) => this.copyFinalLog(id, owner)),
    ]));
  }

  /** One job at a time: a batched copy may resolve after storing only some of its jobs. */
  private async copyFinalLog(id: number, owner: OwnedLog): Promise<void> {
    const pending = owner.pending;
    if (!pending) return;
    try {
      await copyLogs(this.db, [owner.copy], true);
      if (owner.pending === pending) owner.pending = null;
    } catch (e) {
      this.o.log(`job ${id}: log not stored: ${(e as Error).message}`);
    }
  }

  private async checkRunning(states: RunningState[]): Promise<void> {
    const byId = new Map(states.map((r) => [r.id, r]));
    for (const [id, r] of this.running) {
      const row = byId.get(id);
      // Time a user-local model call waits for a helper counts like waiting for an account slot: not toward the deadline, and not as a time without progress.
      const nowMs = Date.now();
      const remote = { queued: row?.queued ?? false, lastLeaseAt: row?.lastLeaseAt ?? null };
      if (r.remoteSeen?.queued) r.remoteWaitMs += nowMs - r.remoteSeen.at;
      r.remoteSeen = { at: nowMs, queued: remote.queued };
      // Up to REMOTE_WAIT_CAP_MS of it; past that a call nobody takes no longer holds the job and its item.
      const waiting = remote.queued && r.remoteWaitMs < REMOTE_WAIT_CAP_MS;
      const late = nowMs - r.startedAt - Math.min(r.remoteWaitMs, REMOTE_WAIT_CAP_MS) >= r.deadlineMin * 60_000;
      const cancel = !!row?.cancel_requested_at || this.stopping;
      // Progress is a new line in the job's log (the job's own output: progress lines, check-tool notes, results); reading its mtime costs one stat.
      let lastLine = Math.max(r.startedAt, waiting ? nowMs : remote.lastLeaseAt ?? 0);
      try { lastLine = Math.max(lastLine, statSync(r.logPath).mtimeMs); } catch { /* no log yet */ }
      const idle = r.flaggedAt === null && Date.now() - lastLine >= r.noProgressMin * 60_000;
      // Past its deadline a job is first asked to stop: the failure is recorded, which the job reads at its item boundaries (ctx.cancelled)
      // and finishes the writes of its current item. Only after the grace does the process get the signals a cancel gets.
      if ((late || idle) && !cancel && r.flaggedAt === null && r.termAt === null) {
        r.flaggedAt = Date.now();
        const msg = r.stopMsg = idle && !late ? noProgressError(r.noProgressMin) : deadlineError(r.deadlineMin);
        await markDeadlineStops(this.db, [{ id, error: msg }]);
        try { appendFileSync(r.logPath, `${now()} ${msg}; the job may finish its current item, and is stopped ${Math.round(this.graceMs / 60_000)} min from now\n`); } catch { /* the log is gone */ }
        this.o.log(`job ${id}: ${msg}; finishing its current item`);
      }
      const graceOver = r.flaggedAt !== null && Date.now() - r.flaggedAt >= this.graceMs;
      if (!cancel && !graceOver) continue;
      if (!r.proc.pid) continue;
      if (r.termAt === null) {
        r.termAt = Date.now();
        const deadline = !cancel;
        if (deadline) {
          try { appendFileSync(r.logPath, `${now()} ${r.stopMsg ?? deadlineError(r.deadlineMin)}; the job did not finish in time and is stopped\n`); } catch { /* the log is gone */ }
        }
        // The job alone: it lets its GitHub writes in flight finish, then stops what it started (src/runner/exec.ts).
        r.proc.term();
        this.o.log(`job ${id}: stopping (${this.stopping ? "runner stopping" : deadline ? `${r.stopMsg} grace over` : "cancel requested"})`);
      } else if (Date.now() - r.termAt >= this.o.killAfterMs) {
        r.proc.kill();
      }
    }
  }

  /**
   * Starts queued jobs: security first (priority 2), then the path to merge (priority 1: the item core's jobs, the merge train's
   * among them, then `task` jobs in claim order, the merge path's first), then the rest by id; `task` jobs only while JOBS_OTHER
   * processes stay free and, under task_admission `inflight`, while fewer task runs than its limit are in flight (src/runner/admission.ts).
   * A job whose step calls Claude (under `inflight`, one that is not a task job) starts only while a Task Runner
   * user who would take its calls (its repo, its step's task and, for a lane job, its item; the people whose started work it is
   * first) has a slot left after the queued calls that user would take (src/remote/room.ts jobRoom), so processes do not sit
   * waiting for slots, unless no job of its step runs. Calls no free runner takes hold nobody's room. A job without a repo param
   * spans repos and is asked about none. Such a job with a repo starts only while a Task Runner may take its calls (the taker
   * rule, src/remote/takers.ts); a job no Task Runner may take waits queued. The room is read once per pass; each start, and each
   * Claude job still preparing its call, holds a slot of one user who would take it.
   */
  private async startJobs(read: TickReads): Promise<void> {
    this.admissionIdle = null;
    const steps = await loadSteps();
    const { jobs: tick, live, on, draining, cap, room: state, limits, poolSteps, admit: admitCfg } = read.stale || !read.wave ? await this.loadStart(Date.now()) : read.wave;
    // Keep a live job's cursor even after its final copy succeeds: this pass may have read its database cursor before
    // that copy. A successful live snapshot also drops owners of terminal jobs (including cancelled queued resumes).
    const liveIds = new Set(live.map((j) => j.id));
    for (const [id, owner] of this.logOwners) {
      if (!owner.pending && !liveIds.has(id) && !this.running.has(id) && !this.unrecorded.has(id)) this.logOwners.delete(id);
    }
    // With workspace tool calls served by the jobs (`workspace_tool_host` job), a resumed task job whose call a Task Runner holds
    // (a job woken by `runner unpark`) serves that call's tools once it runs: it starts first, past the job ceiling and the task
    // share. With the pool's host such a job needs no head start: it only adopts its call and parks again.
    const leased = (await toolHostMode(this.db)) === "job"
      ? await jobsWithLeasedCalls(this.db, tick.queued.filter((q) => q.step === "task" && q.resumes > 0).map((q) => q.id)) : new Set<number>();
    // Task jobs start in the routing's claim order (src/runner/core-route.ts claimOrder): the merge path first (onMergePath), then
    // in each a run already under way, people's work before automatic work, the heaviest item first. Their ids only tell when the
    // schedule queued them.
    const items = await taskJobItems(this.db, tick.queued.flatMap((q) => {
      if (q.step !== "task" || !q.repo) return [];
      try {
        const p = JSON.parse(q.params) as { number?: unknown; task?: unknown };
        return typeof p.number === "number" ? [{ id: q.id, repo: q.repo, number: p.number, task: typeof p.task === "number" ? p.task : null }] : [];
      } catch { return []; }
    }), AUTO_RULE);
    // Within a priority class the other jobs come before the task jobs, so the order is a total one (sort needs that) and the
    // core's short jobs never queue behind task jobs, which leave the other share free anyway.
    const claim = (a: QueuedJob, b: QueuedJob): number => {
      const ta = a.step === "task", tb = b.step === "task";
      if (ta !== tb) return Number(ta) - Number(tb);
      if (!ta) return 0;
      const x = items.get(a.id), y = items.get(b.id);
      return Number(y?.mergePath ?? false) - Number(x?.mergePath ?? false) || Number(b.resumes > 0) - Number(a.resumes > 0)
        || Number(y?.person ?? false) - Number(x?.person ?? false) || (y?.weight ?? 0) - (x?.weight ?? 0);
    };
    const queued = tick.queued.sort((a, b) => Number(leased.has(b.id)) - Number(leased.has(a.id)) || (steps.get(b.step)?.priority ?? 0) - (steps.get(a.step)?.priority ?? 0) || claim(a, b) || a.id - b.id);
    this.jobsWaited = queued.length > 0;
    if (!queued.length) return;
    const running = live.filter((j) => j.state === "running");
    // Automatic jobs wait while the pipeline is off; they are cancelled when it is switched off. While it drains, nothing new starts.
    const st = state ?? await roomState(this.db);
    const pass = await queueRoomPass(this.db, undefined, st);
    const nowMs = Date.now();
    const stalled = stalledTaskJobs(st.queue.all, nowMs);
    this.stalled = stalled.size;
    // The capacity reading stays current under `inflight` too: the health check and `pipeline status` show it.
    const adm = admission(admitCfg.mode, admitCfg.limit, await this.jobCap(st), this.o.maxJobs, taskCounts(live, stalled));
    const rooms = startRooms(st, adm);
    // Claude jobs still preparing their call hold a slot the queue does not show yet, of a Task Runner that would take it, as this pass's starts do.
    const calling = new Map(tick.running.map((r) => [r.id, r.queued || r.lastLeaseAt !== null]));
    for (const j of running) {
      const r = this.running.get(j.id), step = steps.get(j.step);
      if (!r || calling.get(j.id) !== false || nowMs - r.startedAt > PREPARING_MS || !step) continue;
      let claude = false;
      try { claude = usesClaude(modelsOf(step, JSON.parse(j.params) as Params)); } catch { /* not a Claude job */ }
      if (claude && roomGated(adm, j.step === "task")) rooms.take(step.priority ?? 0, jobCalls(j.step, j.repo, j.params));
    }
    const pids: Promise<unknown>[] = [];
    const failed: { id: number; error: string }[] = [];
    // The task jobs the job processes' cap left queued, for the idle-while-waiting check (admissionIdle).
    const held: QueuedJob[] = [];
    try {
      for (const q of queued) {
        if (draining || (q.requested_by === AUTOPILOT_USER && !on)) continue;
        // Woken right after it parked: its earlier process has not been reaped yet.
        if (this.running.has(q.id)) continue;
        const job = { task: q.step === "task", resumed: q.resumes > 0, serving: leased.has(q.id) };
        // A running task job holds a process (pod waits and builds included unless it parks): the other-work share stays free for
        // readings, commands and the core's other short jobs.
        const verdict = admit(adm, this.running.size, job);
        if (verdict === "full") {
          held.push(...queued.slice(queued.indexOf(q)));
          return;
        }
        if (verdict === "wait") {
          if (this.running.size >= adm.activeCap) held.push(q);
          continue;
        }
        const step = steps.get(q.step);
        if (!step) {
          failed.push({ id: q.id, error: "This step does not exist in this build." });
          continue;
        }
        // The claim checks the same rules in one statement; this test spares the model-queue questions for a job that cannot start.
        if (await jobBlock(this.db, steps, { ...wantOf(q.step, q.params), repo: q.repo }, { states: ["running"], mutex: true, active: running, cap })) continue;
        let claude = false;
        try { claude = usesClaude(modelsOf(step, JSON.parse(q.params) as Params)); } catch { /* params are checked when the job runs */ }
        const cls = step.priority ?? 0, calls = jobCalls(q.step, q.repo, q.params);
        if (claude && q.repo && !await pass.taker(calls.repos, q.step, calls.refs)) {
          // A pipeline job waits for a Task Runner; a command-line session job (`workspace try`) is not replanned, so it fails.
          const why = q.step === TRY_STEP ? await noTakerFor(this.db, q.repo, q.step) : null;
          if (why) failed.push({ id: q.id, error: why });
          continue;
        }
        // Nothing of the step runs: it starts anyway, and takes a slot of the room.
        const gated = claude && roomGated(adm, job.task);
        if (gated && running.some((j) => j.step === step.name) && rooms.room(cls, calls) <= 0) continue;
        // A step flagged `isolate`, and a job in two worker crashes, keep a process of their own.
        const pooled = pooledStep(poolSteps, step.name) && !step.isolate && !this.pool?.quarantined(q.id);
        const spawned = await this.start(q, step, steps, cap, tick.logCursors.get(q.id), limits, pooled);
        if (spawned) {
          // Written at once, beside the next starts: a runner that takes over stops what the process left running by its pid (recover).
          if (spawned.pid !== null) pids.push(setPids(this.db, [{ id: q.id, pid: spawned.pid }]).catch((e: unknown) => this.fault(`job ${q.id}: pid not stored`, e)));
          running.push({ id: q.id, step: step.name, state: "running", repo: q.repo, number: numberOfParams(q.params), params: q.params, items: null, requested_by: q.requested_by, resumes: q.resumes, cancel_requested_at: null, started_at: null, pid: spawned.pid });
          if (gated) rooms.take(cls, calls);
          admitted(adm, job);
        }
      }
    } finally {
      await Promise.all(pids);
      await failQueued(this.db, failed);
      // In the finally: a pass that ends with the job processes full returns from inside the loop.
      this.admissionIdle = admissionIdle(adm, this.running.size, held, new Map(live.map((j) => [j.id, j.requested_at])), Date.now());
    }
  }

  /**
   * The most job processes now: the capacity of the Task Runners and build environments (src/runner/capacity.ts), read at most every
   * CAPACITY_EVERY_MS, within the ceiling `maxJobs`. A change is stored as the job capacity mark (the runner health check shows it) and logged.
   */
  private async jobCap(st: RoomState): Promise<number> {
    const nowMs = Date.now();
    if (this.capacity && nowMs - this.capacity.at < CAPACITY_EVERY_MS) return this.capacity.c.max;
    try {
      const c = await readJobCapacity(this.db, st, this.o.maxJobs, nowMs, this.pool?.reading());
      this.capacity = { at: nowMs, c };
      this.passed("job capacity");
      const value = JSON.stringify(c);
      if (value !== this.storedCapacity) {
        await saveLaneState(this.db, [{ kind: "mark", step: JOB_CAPACITY_MARK, value }]);
        if (this.storedCapacity === "" || this.capacity.c.max !== (JSON.parse(this.storedCapacity) as JobCapacity).max) this.o.log(`runner: ${capacityText(c)}`);
        this.storedCapacity = value;
      }
    } catch (e) {
      this.fault("job capacity", e);
      // Without a reading, the last one, or the ceiling before any.
      this.capacity = { at: nowMs, c: this.capacity?.c ?? { max: this.o.maxJobs, inference: 0, pods: 0, other: 0, floor: 0, ceiling: this.o.maxJobs } };
    }
    return this.capacity.c.max;
  }

  /** The job's claim, then its process; null when another job holds the step, the claim failed or the pool has no room for it. */
  /** `limits`: the settings the job's deadlines follow, as the tick read them; `pooled`: it runs in the worker pool. */
  private async start(q: QueuedJob, step: StepDef, steps: Map<string, StepDef>, cap: number, cursor: LogCursor | undefined, limits: DeadlineLimits, pooled: boolean): Promise<{ pid: number | null } | null> {
    const id = q.id, stepName = step.name;
    // endJob can queue a resume before the previous run's final copy and cleanup have finished.
    if (this.running.has(id)) return null;
    const pool = pooled ? this.workerPool() : null;
    if (pool && pool.room() <= 0) return null;
    const logPath = join(this.o.logs, `job-${id}.log`);
    const owner = this.logOwners.get(id) ?? { copy: JobLogCopy.open(id, logPath, cursor), pending: null };
    const logCopy = owner.copy;
    const deadlineMin = this.maxMin(stepName, q.limit ?? undefined, limits);
    const mutexSteps = step.exclusive ? [...steps.values()].filter((x) => x.exclusive === step.exclusive).map((x) => x.name) : [];
    // One guarded statement: a command-line run cannot take the step in between.
    const claimed = await claimJob(this.db, { id, step: stepName, repo: q.repo, number: numberOfParams(q.params), task: taskOfParams(q.params), lane: laneOf(q.params), cap: cap === Infinity ? null : cap, mutexSteps, logPath });
    if (!claimed) return null;
    this.logOwners.set(id, owner);
    let ended = (_e: PoolEnd): void => {};
    const exited = new Promise<void>((resolve) => {
      ended = (e) => {
        void rootSection("job-end", () => this.finish(id, e))
          .catch((err) => {
            this.unrecorded.set(id, e);
            this.o.log(`job ${id}: end not recorded: ${(err as Error).message}`);
          })
          // After the end is recorded (or not): resumeJob and the deadline notes append to the file first.
          .then(() => {
            owner.pending = {};
            return this.copyFinalLog(id, owner);
          })
          .finally(() => {
            if (this.running.get(id)?.exited === exited) this.running.delete(id);
            resolve();
          });
      };
    });
    let proc: JobProc;
    if (pool) {
      const started = section("pool-start", () => pool.start(id, logPath, deadlineMin, (e) => ended(e), stepName));
      if (!started) {
        // Claimed, but no worker took it (room() said there was): the job ends as one whose process did not start, and resumes.
        ended({ code: null, signal: null, spawnError: "No worker of the runner's pool took the job.", graceful: true });
        await exited;
        return null;
      }
      proc = { pid: started.pid, pooled: true, term: () => pool.stop(id), kill: () => pool.kill(id) };
    } else {
      const child = section("spawn", () => this.spawnJob(id, logPath, deadlineMin));
      // Registered before any await, so abandon() reaches every child that runs.
      let spawnError: string | null = null;
      child.on("error", (e) => (spawnError = e.message));
      child.on("close", (code, signal) => ended({ code, signal, spawnError, graceful: false }));
      proc = {
        pid: child.pid, pooled: false,
        // The job process alone: it lets its GitHub writes in flight finish, then stops its process group (src/runner/exec.ts).
        term: () => { if (child.pid) try { process.kill(child.pid, "SIGTERM"); } catch { /* already gone */ } },
        kill: () => { if (child.pid) killGroup(child.pid, "SIGKILL"); },
      };
    }
    this.running.set(id, { proc, termAt: null, exited, startedAt: Date.now(), deadlineMin, logPath, logCopy, flaggedAt: null, noProgressMin: this.noProgressMin(stepName, limits), stopMsg: null, remoteWaitMs: 0, remoteSeen: null });
    this.o.log(`job ${id}: started (${proc.pooled ? "worker pool, " : ""}pid ${proc.pid})`);
    return { pid: proc.pid ?? null };
  }

  /** A process of the job's own: `autocraft-server runner exec <id>`, its own process group, its output to the job's log. */
  private spawnJob(id: number, logPath: string, deadlineMin: number): ChildProcess {
    const fd = openSync(logPath, "a");
    const viaRunner = forwardsListens(this.db);
    let child: ChildProcess;
    try {
      child = spawn(process.execPath, [CLI, "runner", "exec", String(id)], {
        detached: true,
        stdio: viaRunner ? ["ignore", fd, fd, "ipc"] : ["ignore", fd, fd],
        env: { ...dbEnv(this.o.dbTarget), [JOB_DEADLINE_ENV]: String(deadlineMin), ...(viaRunner ? { [LISTEN_VIA_ENV]: "parent" } : {}) },
      });
    } finally {
      closeSync(fd);
    }
    niceChild(child, this.o.log);
    if (viaRunner) forwardListens(this.db, child);
    return child;
  }

  /** The worker pool (src/runner/pool.ts), started at its first pooled job. */
  private workerPool(): WorkerPool {
    this.pool ??= new WorkerPool({ db: this.db, dbTarget: this.o.dbTarget, logs: this.o.logs, killAfterMs: this.o.killAfterMs, forward: forwardsListens(this.db), log: this.o.log, ...(this.o.workers !== undefined && { size: this.o.workers }) });
    return this.pool;
  }

  /** Records the end; a pooled job whose worker went away under it (`graceful`) resumes as after a runner stop. */
  private async finish(id: number, e: PoolEnd): Promise<void> {
    const r = await endJob(this.db, id, e.code, e.signal, e.spawnError, this.stopping || e.graceful);
    if (r) this.o.log(`job ${id}: ${r.state === "queued" ? "queued to resume" : r.state === "waiting" ? "parked" : r.state}${r.state === "failed" && r.error ? `: ${r.error}` : ""}`);
  }

  /** True when it recorded one. */
  private async recordEnds(): Promise<boolean> {
    let some = false;
    for (const [id, e] of [...this.unrecorded]) {
      try {
        await this.finish(id, e);
        this.unrecorded.delete(id);
        // Recording an end can append a resume note after the close callback already copied the log.
        const owner = this.logOwners.get(id);
        if (owner) owner.pending = {};
        some = true;
      } catch (err) {
        this.o.log(`job ${id}: end still not recorded: ${(err as Error).message}`);
      }
    }
    return some;
  }

  /**
   * Fencing, after the leader lease was lost (src/db/leader.ts): starts nothing more and kills every job's process group at
   * once, writing nothing. The new leader's recover() resumes or fails the jobs, as after a crash.
   */
  abandon(): void {
    this.stopping = true;
    for (const r of this.running.values()) if (r.proc.pid && !r.proc.pooled) killGroup(r.proc.pid, "SIGKILL");
    this.pool?.abandon();
  }

  /** Resolves when every running job has ended. */
  async idle(): Promise<void> {
    while (this.running.size) await Promise.all([...this.running.values()].map((r) => r.exited));
  }

  /**
   * Stops every running job (SIGTERM, then SIGKILL after the grace time) and waits for them; each unfinished job is queued to resume
   * (endJob). The stop is marked meanwhile (noteStopping), so a runner that takes over before it ends resumes the jobs it left as
   * after a stop.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    const noted = noteStopping(this.db).then(() => true, (e: unknown) => (this.o.log(`runner: the stop is not marked: ${(e as Error).message}`), false));
    const cancels = exclusive(() => this.cancels());
    const timer = setInterval(() => void cancels.skip().catch((e) => this.o.log(`cancels: ${(e as Error).message}`)), 500);
    await cancels.run();
    await this.idle();
    clearInterval(timer);
    await this.pool?.close();
    await this.recordEnds();
    // One best-effort final pass; an unavailable store must not keep shutdown waiting for a successful write.
    await this.copyRunningLogs();
    if (await noted && !this.unrecorded.size) await noteStopped(this.db).catch((e: unknown) => this.o.log(`runner: the stop's mark is not removed: ${(e as Error).message}`));
    await this.planThread.close();
  }

  /** Polls until `signal` aborts, then stops running jobs. */
  async serve(signal: AbortSignal, pollMs = 2000): Promise<void> {
    await this.recover();
    while (!signal.aborted) {
      try {
        await this.tick();
      } catch (e) {
        this.o.log(`runner: ${(e as Error).stack ?? e}`);
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, pollMs);
        signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
      });
    }
    await this.stop();
  }
}
