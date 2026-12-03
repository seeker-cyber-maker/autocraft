// `autocraft-server runner worker <n>`: one process of the runner's worker pool (src/runner/pool.ts). It runs the jobs the
// runner sends it side by side, each in its own scope (src/runner/job-scope.ts) with its own log file, on one database pool
// (role `worker`) and the runner's listening connection (src/db/ipc-listener.ts). Messages on the IPC channel:
//   runner → worker  start {id, step, logPath, deadlineMin}  stop {id}  hosts {fewest}
//   worker → runner  ready  ended {id, code}  stuck {id}  beat {rssMb, lagMs, jobs, hosts}
// `ended` carries the exit code the job's own process would have exited with (src/runner/exec.ts), so the runner records
// every end the same way (endJob).
import { createWriteStream, type WriteStream } from "node:fs";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { startWorkspaceHost, toolHostMode, type WorkspaceHost } from "../build/workspace-host.ts";
import { openDb } from "../db/open.ts";
import { runJobScoped, type ScopedJob } from "./exec.ts";
import { JobScope, routeConsoleToJobs } from "./job-scope.ts";

export const POOL_KIND = "pool";
export type ToWorker =
  | { k: typeof POOL_KIND; op: "start"; id: number; step?: string; logPath: string; deadlineMin: number }
  | { k: typeof POOL_KIND; op: "stop"; id: number }
  /** The fewest workspaces another worker that takes workspaces hosts; null when no other takes them. */
  | { k: typeof POOL_KIND; op: "hosts"; fewest: number | null };
export type FromWorker =
  | { k: typeof POOL_KIND; op: "ready" }
  | { k: typeof POOL_KIND; op: "ended"; id: number; code: number }
  | { k: typeof POOL_KIND; op: "stuck"; id: number }
  | { k: typeof POOL_KIND; op: "beat"; rssMb: number; lagMs: number; jobs: number[]; hosts: number };

export const isPoolMessage = (m: unknown): m is { k: typeof POOL_KIND; op: string } =>
  typeof m === "object" && m !== null && (m as { k?: unknown }).k === POOL_KIND && typeof (m as { op?: unknown }).op === "string";

/** How often a worker reports its memory, event-loop delay and jobs. */
export const BEAT_MS = 2000;
/** A worker whose event-loop delay (p99 over a beat) is above this takes no new job or workspace: its jobs already wait for each other. */
export const WORKER_LAG_MAX_MS = 500;
/**
 * How long a worker waits, per workspace it hosts beyond the fewest another worker hosts, before it takes a free workspace
 * (at most HOST_YIELD_MAX_MS): the worker hosting fewer takes it first, so the workspaces spread over the workers.
 */
export const HOST_YIELD_MS = 100;
export const HOST_YIELD_MAX_MS = 1_000;
/** Longest wait at a stop for the workspace host to give its serve leases up. */
const HOST_CLOSE_MS = 5_000;
/** How long an ended job's leftover work may run on before the worker reports it stuck, and the runner retires the worker. */
export const SETTLE_MS = 30_000;

type Running = { scope: JobScope; job: ScopedJob; log: WriteStream; step: string | null };

/** An event-loop stall this long is logged with the jobs the worker runs. */
export const STALL_LOG_MS = 1000;

export async function workerMain(o: { settleMs?: number } = {}): Promise<void> {
  const settleMs = o.settleMs ?? SETTLE_MS;
  const send = (m: FromWorker): void => {
    if (process.connected) process.send!(m, undefined, undefined, () => undefined);
  };
  routeConsoleToJobs();
  const jobs = new Map<number, Running>();
  const waiting: ToWorker[] = [];
  let db: Awaited<ReturnType<typeof openDb>> | null = null;
  /** The runner's last `hosts` message: the fewest workspaces another hosting worker holds. */
  let fewest: number | null = null;

  const start = (m: Extract<ToWorker, { op: "start" }>): void => {
    if (jobs.has(m.id) || !db) return;
    const log = createWriteStream(m.logPath, { flags: "a" });
    log.on("error", (e) => console.error(`job ${m.id}: log not written: ${e.message}`));
    const scope = new JobScope(m.id, (t) => void log.write(t));
    const job = runJobScoped(m.id, { db, scope, deadlineMin: m.deadlineMin > 0 ? m.deadlineMin : null });
    jobs.set(m.id, { scope, job, log, step: m.step ?? null });
    void job.done.then(async (code) => {
      // A job stopped mid-step ends as its process's exit ended it; one whose step returned leaves shared work running.
      const cut = !job.isSettled();
      scope.end({ cut });
      await new Promise<void>((r) => log.end(r));
      jobs.delete(m.id);
      send({ k: POOL_KIND, op: "ended", id: m.id, code });
      // The job's leftover work unwinds at its next database or GitHub access (JobEndedError); work that does not keeps memory
      // and timers in this process, which the runner then replaces once its other jobs have ended.
      if (!cut) return;
      let timer: NodeJS.Timeout | undefined;
      const over = await Promise.race([job.settled.then(() => true), new Promise<boolean>((r) => { timer = setTimeout(() => r(false), settleMs).unref(); })]);
      clearTimeout(timer);
      if (!over) {
        console.error(`job ${m.id}: its work still runs ${Math.round(settleMs / 1000)} s after its end`);
        send({ k: POOL_KIND, op: "stuck", id: m.id });
      }
    });
  };
  const handle = (m: ToWorker): void => {
    if (m.op === "start") start(m);
    else if (m.op === "stop") void jobs.get(m.id)?.job.stop();
    else if (m.op === "hosts") fewest = m.fewest;
  };
  // Attached before the database opens, so no start is lost; starts wait for it.
  process.on("message", (m: unknown) => {
    if (!isPoolMessage(m)) return;
    if (db) handle(m as ToWorker);
    else waiting.push(m as ToWorker);
  });
  // The runner is gone: its successor resumes the jobs (recoverJobs); what they started stops with this process.
  process.on("disconnect", () => {
    for (const r of jobs.values()) r.scope.killChildren(0);
    process.exit(1);
  });
  const hostStop = new AbortController();
  let host: WorkspaceHost | null = null;
  // A stop of the worker stops each job as SIGTERM stopped a job's process, and gives up the serve leases of the workspaces it
  // hosts where nothing runs, so other workers take them at once; the worker exits once all its jobs have ended and the leases
  // are given up.
  process.once("SIGTERM", () => {
    hostStop.abort();
    let closed = false;
    let timer: NodeJS.Timeout | undefined;
    void Promise.race([
      host?.close().catch(() => undefined),
      // The database may be gone: the leases then run out, or are taken over once this process has exited.
      new Promise<void>((r) => { timer = setTimeout(r, HOST_CLOSE_MS); }),
    ]).then(() => { clearTimeout(timer); closed = true; });
    for (const r of jobs.values()) void r.job.stop();
    const leave = setInterval(() => { if (!jobs.size && closed) process.exit(0); }, 100);
    leave.unref();
  });

  db = await openDb();
  const opened = db;
  const lag = monitorEventLoopDelay({ resolution: 20 });
  lag.enable();
  let lagMs = 0;
  // Serves leased model calls' workspace tool calls under the setting workspace_tool_host `pool` (src/build/workspace-host.ts); a
  // workspace this process held is taken over by another holder once the process has exited. A worker whose event loop lags
  // takes no new workspace, as it takes no new job: another worker takes it.
  host = startWorkspaceHost(opened, hostStop.signal, {
    accepting: async () => !hostStop.signal.aborted && lagMs < WORKER_LAG_MAX_MS && (await toolHostMode(opened)) === "pool",
    log: (l) => console.error(l),
    yieldMs: () => (fewest === null ? 0 : Math.min(HOST_YIELD_MAX_MS, Math.max(0, (host?.held.length ?? 0) - fewest) * HOST_YIELD_MS)),
  });
  for (const m of waiting.splice(0)) handle(m);
  // Not unref'd: the beat keeps an idle worker alive, waiting for the runner's next start.
  setInterval(() => {
    lagMs = Math.round(lag.percentile(99) / 1e6);
    send({ k: POOL_KIND, op: "beat", rssMb: Math.round(process.memoryUsage().rss / 2 ** 20), lagMs, jobs: [...jobs.keys()], hosts: host?.held.length ?? 0 });
    lag.reset();
  }, BEAT_MS);
  // A timer that fires late means something held the event loop; the jobs running then are the suspects. Only logs.
  let expected = Date.now() + 100;
  setInterval(() => {
    const late = Date.now() - expected;
    expected = Date.now() + 100;
    if (late >= STALL_LOG_MS) console.error(`event loop stalled ${Math.round(late)} ms; running: ${[...jobs].map(([id, r]) => `${id}${r.step ? ` ${r.step}` : ""}`).join(", ") || "none"}`);
  }, 100).unref();
  send({ k: POOL_KIND, op: "ready" });
}
