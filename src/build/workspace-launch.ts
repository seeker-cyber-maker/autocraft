// The workspace half of the pod launcher: one pass every PASS_MS, per kubernetes environment, after the build-task pass.
//
//   requested  → starting  volume and pod created when a workspace slot is free
//   starting   → seeding   the pod runs and its container is ready; the node is recorded
//   seeding    → ready     `git archive <base_sha>` from AutoCraft's clone streamed into `ws untar`, which commits it
//   ready      → parked    no call for IDLE_PARK_MS, or at once for a pushing item session whose item has no queued or
//                          running task; no bound remote call queued or leased and no background command running:
//                          checkpoint, pod deleted, volume kept (PARKED_VOLUME_MS, then deleted). With workspace_wait_park, also
//                          an item session's workspace whose run waits on something that does not use it (waitParks).
//   ready      → parked    a requested workspace waits for a slot and this one is idle (src/build/workspace-idle.ts holdsSlot):
//                          as many as wait, least recently used first, the same way
//   parked     → requested its bound remote call is queued or leased, or a session asks for it (resumeWorkspace). With
//                          workspace_wait_park, an item session's workspace whose call is only queued waits while the pool has
//                          requests waiting (waitHolds), and comes back when the call is leased. The new
//                          pod uses the kept volume, which seeding only checks (never seeds again); without one, seeding
//                          fills a new volume from the base and applies the checkpoint. A resume onto a volume whose node
//                          is gone drops the volume and rebuilds, unless the last checkpoint failed.
//   resuming   → parked    a resume that cannot start or seed goes back to parked with its kept volume and checkpoint, up to
//                          RESUME_TRIES times; then it stays parked with the reason in its error.
// A parked volume whose last checkpoint failed holds work no checkpoint has: it is kept past PARKED_VOLUME_MS.
// A review's own workspace ends once its job is gone and not resuming, or, made outside a job, once parked (reviewWorkspaceDone).
// An item session's workspace ends once its session has ended (sessionRelease).
// A workspace that leaves its slot (parked, ended, failed) sends the item core a capacity-freed re-check.
//   any live   → failed    the pod could not start or seed, or passed its time limit; pod and volume deleted
//   ended                  set by whoever is done with it; the pass deletes pod and volume
// While ready, a checkpoint (`git diff --binary` against the base commit) is stored every CHECKPOINT_EVERY_MS. Seeding,
// checkpoints and parking run in the background, at most one per workspace, so a slow exec never holds up the pass.
// Stateless between passes apart from what is in flight: after a restart a `seeding` row seeds again (from an empty tree).
// A pod of a resumed workspace has a new name (workspaceName with an incarnation), and so has a volume it rebuilds on.
// A layout-2 workspace (src/build/workspace-layout.ts) first reads its CI gate at the base commit (`prepared`, in the
// background while requested), picks the node whose warm version its target starts from when it starts (`warm`), and
// while seeding also copies in the gate's extra checkouts and sets the checkout's mtimes.
import { UPSTREAM_CLONE_TOOL } from "./workspace-tools.ts";
import { spawn } from "node:child_process";
import type { Db } from "../db/index.ts";
import { exec, fixupDir, GIT_ENV, gitDirEnv, Git, HARDENING } from "../github/git.ts";
import { ownerOf, slugOf } from "../owners.ts";
import { loadJobs } from "../data/jobs/index.ts";
import { failStuckCalls, loadEnvPass, loadWorkspaces, loadWorkspacePass, patchWorkspaces, reviewWorkspaceJob } from "../data/build/index.ts";
import type { WorkspacePass } from "../data/build/index.ts";
import { envSettings } from "./envs.ts";
import { KubeError, type KPod, type KubeApi } from "./kube-api.ts";
import { podPhases, recordPodPhases, SEEDED_PHASE } from "./pod-phases.ts";
import type { LauncherDeps } from "./launcher.ts";
import { CREATE_TRIES, ciCheckout, LIST_GRACE_MS, PENDING_LIMIT_MS, PULL_LIMIT_MS, PULL_REASONS, quantity, STUCK_MS, type KubeSettings } from "./pods.ts";
import { repoWarmTarget } from "./sizing.ts";
import { RESIZE_HOLD_MS, resizePending, workspaceCpu } from "./workspace-cpu.ts";
import { warmKeyOf } from "./tasks.ts";
import { COPY_MARK_FILE, type WarmTarget, type WarmUse } from "./warm-mount.ts";
import { warmBytes } from "./warm-queue.ts";
import type { WarmStatus } from "./warm-status.ts";
import { chooseWarm, LAYOUT_CI, sha256, warmOf, WARM_CHANGED_DIRS, WARM_CHANGED_FILES, WARM_MTIMES_SH, workspacePreparedOf, workspaceStorageBytes, type WorkspacePrepared, type WorkspaceWarm } from "./workspace-layout.ts";
import { fetchPodKept, MEMBER_OPT_MARK, MEMBER_OPT_SH, memberOptConfig, workspaceEnvSelector, workspaceName, workspacePodSpec, workspacePvcSpec, workspaceSelector, WS_CONTAINER, type WorkspaceCiLayout } from "./workspace-pods.ts";
import { SRC_ROOT } from "./workspace-tool-specs.ts";
import { checkoutRefs, resolveGate } from "../worker/gate.ts";
import { gateConfig } from "./gate-settings.ts";
import { EXT_ARCHIVE_MAX_BYTES, gateStepEnv } from "../worker/environment.ts";
import { CARGO_MARK_FILE, changedFrom, parseLsTree, type CopyMark } from "../worker/warm-copy.ts";
import { describeHeader, endWorkspace, execInWorkspace, execWs, getCheckpoint, getWorkspace, itemSessionOf, limitsOf, LIVE_STATES, moveWorkspace, POD_STATES, RESUME_TRIES, resumeWorkspace, type WorkspaceRow, type WorkspaceStateName, type WsCallResult } from "./workspaces.ts";
import { effect } from "../db/effects.ts";
import { liveSessions, liveTasks, liveTasksMany } from "../data/task/index.ts";
import { loadOpenTasks, workspaceInUse } from "../data/build/index.ts";
import { readConfig, SETTINGS } from "../data/control/index.ts";
import { workspaceSlotWaiters } from "../data/item/index.ts";
import { itemId, type ItemKey } from "../item/contract.ts";
import { workspaceFreed, workspaceReady } from "./core-events.ts";
import { backgroundRunning, boundCall, callRunning, idleReady, lastActive } from "./workspace-idle.ts";

export const SEED_LIMIT_MS = 10 * 60_000;
export const IDLE_PARK_MS = 30 * 60_000;
export const CHECKPOINT_EVERY_MS = 10 * 60_000;
/** A parked workspace's volume is deleted after this long; the checkpoint stays, and a resume rebuilds from base plus checkpoint. */
export const PARKED_VOLUME_MS = 60 * 60_000;
/** A parked workspace whose volume is gone ends this long after it parked; the checkpoint stays on the row. */
export const PARKED_END_MS = 24 * 3600_000;
/** A resume onto a kept volume whose pod is still unscheduled after this long asks whether the volume's node is gone. */
export const RESUME_PENDING_MS = 3 * 60_000;
/** A node not ready for this long counts as gone, with the volumes it holds. */
export const NODE_LOST_MS = 5 * 60_000;
/** How often seeding checks a kept volume again after an unclear answer. */
const KEPT_RETRY_MS = 10_000;
/** The longest a workspace takes from requested (or parked) to ready before the launcher fails it; a minute more covers its pass interval. */
export const READY_LIMIT_MS = PENDING_LIMIT_MS + SEED_LIMIT_MS + 60_000;
/** While the bound remote call is leased, the idle time is counted from at most this long ago, so it parks only after the lease ends. */
const LEASE_TOUCH_MS = 60_000;
/** A bound call back in the queue (its Task Runner was lost) gets a fresh checkpoint for the next session's prompt, tried this often. */
const REQUEUE_CHECKPOINT_MS = 60_000;
export const MAX_SOURCE_BYTES = 512 * 1024 ** 2;
export const MAX_CHECKPOINT_BYTES = 5 * 1024 ** 2;
const CREATE_BACKOFF_MS = 60_000;
const CHECKPOINT_FILE = "/work/.ws/checkpoint.diff";
const RESUME_FILE = "/work/.ws/resume.diff";
/** Reads of a layout-2 workspace's CI gate before it fails, and the wait between them. */
export const PREPARE_TRIES = 3;
const PREPARE_RETRY_MS = 30_000;
/** A pod pinned to a warm node that the scheduler cannot place there for this long starts again cold, on any node. */
export const WARM_PLACE_MS = 3 * 60_000;
/**
 * The script that writes the workspace's diff against the commit in `$1` to `/work/.ws/<name>.diff`, with its own index copy and
 * temporary files per name. `flags` go before the commit. The diff is cut one byte past the cap, so an oversized one shows as such;
 * head stopping early makes git's status 141. It works on a copy of the index, so the session's index and its lock are never touched.
 * The copy keeps the index's mtime (cp -p): git re-reads a file whose mtime is not older than the index, so an edit of the same size
 * made in the second the index was written still shows, which a copy with a new mtime would hide.
 */
export const diffScript = (name: string, flags = ""): string => `set -e
GIT_INDEX_FILE=/work/.ws/${name}.index
export GIT_INDEX_FILE
rm -f "$GIT_INDEX_FILE" "$GIT_INDEX_FILE.lock"
cp -p .git/index "$GIT_INDEX_FILE" 2>/dev/null || :
git add -A -N
{ git diff --binary --no-ext-diff --no-textconv${flags ? ` ${flags}` : ""} "$1"; echo $? >/work/.ws/${name}.rc; } | head -c ${MAX_CHECKPOINT_BYTES + 1} >/work/.ws/${name}.tmp
rc=$(cat /work/.ws/${name}.rc)
[ "$rc" = 0 ] || [ "$(wc -c </work/.ws/${name}.tmp)" -gt ${MAX_CHECKPOINT_BYTES} ] || exit "$rc"
mv /work/.ws/${name}.tmp /work/.ws/${name}.diff`;
const CHECKPOINT_SH = diffScript("checkpoint");

/** What is in flight between passes. */
export class WorkspaceState {
  busy = new Map<number, Promise<void>>();
  unknownSince = new Map<number, number>();
  /** When each workspace's last checkpoint was tried, so a failing one is retried on the same schedule, not every pass. */
  checkpointTried = new Map<number, number>();
  backoff = new Map<string, number>();
  counts = new Map<string, string>();
  /** Failed reads of each requested workspace's CI gate: how many, and when the next may start. */
  prepareTries = new Map<number, { tries: number; next: number }>();
  /** The idle ready workspaces being parked for a requested one that waits for their slot. */
  yielding = new Set<number>();
  /** Per workspace, the pod resize the kubelet reported it cannot apply now that the log already has. */
  resizeNoted = new Map<number, string>();
  /** Per workspace, the last failure of lowering its CPU request that the log has. */
  lowerFailed = new Map<number, string>();
  /** The nodes' warm status, shared with the build-task launcher (it refreshes it); null: no workspace starts warm. */
  warm: WarmStatus | null = null;
  /** Resolves when nothing runs in the background (tests). */
  async idle(): Promise<void> {
    while (this.busy.size) await Promise.allSettled([...this.busy.values()]);
  }
}

/**
 * Fails the calls still marked running past their deadline (their time limit plus CALL_GRACE_MS): the process that ran them
 * died (a runner or dashboard pod replaced mid-call), so nothing will settle them. Rows without a deadline are the
 * session relay's own, taken over when its job resumes. Returns the rows failed.
 */
export async function sweepStuckCalls(db: Db, now: number): Promise<number> {
  return await failStuckCalls(db, new Date(now).toISOString());
}

type EnvRow = { id: string; enabled: boolean };
/** `ended`: the item session the workspace belongs to has ended; `idle`: it is a pushing session whose `item` has no live task. */
type Release = { kind: "ended" } | { kind: "idle"; item: ItemKey };
/**
 * What a pass reads to park an item session's workspace while its run waits (workspace_wait_park): the grace and the condition,
 * whether the pool has requests waiting (`requested` rows, or items waiting for a workspace slot), and per item whose session
 * holds an idle ready workspace its open gate build tasks: when the first was queued, and whether one is still queued.
 */
type WaitPark = { graceMs: number; when: "pool" | "pool-or-long"; pressure: boolean; items: Map<number, ItemKey>; gate: Map<string, { since: number; queued: boolean }> };
type Ctx = { d: LauncherDeps; state: WorkspaceState; api: KubeApi; env: EnvRow; s: KubeSettings; now: () => number; pass: WorkspacePass; release: Map<number, Release>; waitPark: WaitPark | null };

const clean = (s: string | undefined): string => (s ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 300);
const errText = (e: unknown): string => clean(e instanceof Error ? e.message : String(e));

export async function workspacePass(d: LauncherDeps, state: WorkspaceState): Promise<void> {
  try {
    // Loaded here: the session module imports this one.
    const { sweepSessions } = await import("./workspace-session.ts");
    await sweepSessions(d.db, d.log);
  } catch (e) {
    d.log(`workspace launcher: session sweep: ${(e as Error).stack ?? e}`);
  }
  try {
    await sweepStuckCalls(d.db, (d.now ?? Date.now)());
  } catch (e) {
    d.log(`workspace launcher: call sweep: ${(e as Error).stack ?? e}`);
  }
  const api = d.api;
  if (!api) return;
  const envs = (await loadEnvPass(d.db, "workspace")).envs;
  for (const env of envs) {
    const s = envSettings(env);
    if (s.warmWriter) continue;
    try {
      await envPass({ d, state, api, env, s, now: d.now ?? Date.now, pass: { rows: [], calls: new Map(), bound: new Map(), queuedSince: new Map() }, release: new Map(), waitPark: null });
    } catch (e) {
      d.log(`workspace launcher: ${env.id}: ${(e as Error).stack ?? e}`);
    }
  }
}

const liveRows = async (c: Ctx): Promise<WorkspaceRow[]> =>
  [...(await loadWorkspaces(c.d.db, { env: c.env.id, states: LIVE_STATES })).values()].sort((a, b) => a.id - b.id);

/** Patches a row only while columns of it still hold what the pass read. */
async function patchIf(c: Ctx, w: WorkspaceRow, whereState: WorkspaceStateName[], where: Partial<Pick<WorkspaceRow, "pvc" | "pod" | "checkpoint_error">>, set: Partial<Omit<WorkspaceRow, "id">>): Promise<boolean> {
  return await patchWorkspaces(c.d.db, [{ id: w.id, whereState, where, set }]) > 0;
}

async function envPass(c: Ctx): Promise<void> {
  const { api, s } = c;
  const ns = s.namespace;
  const [pods, pvcs] = await Promise.all([api.listPods(ns, workspaceEnvSelector(c.env.id)), api.listPvcs(ns, workspaceEnvSelector(c.env.id))]);
  c.pass = await loadWorkspacePass(c.d.db, c.env.id, c.now());
  c.release = await sessionRelease(c);
  c.waitPark = await waitParkOf(c);
  for (const w of c.pass.rows) if (!c.state.busy.has(w.id)) await advance(c, w, pods);
  for (const w of c.pass.rows) if (w.state === "ready" && !c.state.busy.has(w.id)) await cpuPass(c, w, pods);

  const back = c.state.backoff.get(c.env.id);
  if (c.env.enabled && !(back && back > c.now())) {
    const rows = await liveRows(c);
    let active = rows.filter((w) => POD_STATES.includes(w.state as WorkspaceStateName)).length;
    // With workspace_wait_park, a workspace whose call a Task Runner already leased starts first: its session waits for it.
    const order = c.waitPark ? [...rows].sort((a, b) => Number(boundCall(c.pass, b) === "leased") - Number(boundCall(c.pass, a) === "leased")) : rows;
    // The requested workspaces left without a slot, a CI layout whose gate is still unread included: it starts once one is free.
    let waiting = 0;
    for (const w of order) {
      if (w.state !== "requested") continue;
      if (active >= s.workspaceSlots) {
        waiting++;
        continue;
      }
      if (c.state.busy.has(w.id)) continue;
      if (w.layout === LAYOUT_CI && w.prepared === null) {
        if ((c.state.prepareTries.get(w.id)?.next ?? 0) <= c.now()) background(c, w.id, () => prepare(c, w.id));
        continue;
      }
      if (!await start(c, w)) break;
      active++;
    }
    if (waiting) await yieldSlots(c, rows, waiting);
  }

  // Pods and volumes no live row owns: ended and failed workspaces, a parked one's old pod, a create that failed late, and
  // fetch pods whose workspace is no longer ready on the pod they were made for, or that outlived any fetch.
  const owned = await liveRows(c);
  const podNames = new Set(owned.filter((w) => POD_STATES.includes(w.state as WorkspaceStateName)).map((w) => w.pod));
  const pvcNames = new Set(owned.map((w) => w.pvc));
  const kept = (p: KPod): boolean => podNames.has(p.metadata.name) || fetchPodKept(p, owned, c.now());
  for (const p of pods) if (!kept(p) && !p.metadata.deletionTimestamp) await api.deletePod(ns, p.metadata.name).catch((e: Error) => c.d.log(`workspace launcher: delete pod ${p.metadata.name}: ${e.message}`));
  for (const v of pvcs) if (!pvcNames.has(v.metadata.name)) await api.deletePvc(ns, v.metadata.name).catch((e: Error) => c.d.log(`workspace launcher: delete volume ${v.metadata.name}: ${e.message}`));
  for (const m of [c.state.unknownSince, c.state.checkpointTried, c.state.prepareTries, c.state.resizeNoted, c.state.lowerFailed]) for (const id of m.keys()) if (!owned.some((w) => w.id === id)) m.delete(id);

  const n = (st: string) => owned.filter((w) => w.state === st).length;
  const line = `${n("starting") + n("seeding") + n("ready")}/${s.workspaceSlots} running (${n("ready")} ready), ${n("parked")} parked, ${n("requested")} waiting`;
  if (c.state.counts.get(c.env.id) !== line) {
    c.state.counts.set(c.env.id, line);
    c.d.log(`workspace launcher: ${c.env.id}: workspaces ${line}`);
  }
}

/**
 * The item-session workspaces this pass lets go of before their idle time. A pushing session keeps its tree for its item's next
 * pushing task, but its pod holds a slot only while the item has a queued or running task: done, failed, held, closed or merged,
 * it parks (the next task resumes it). A workspace whose session ended (or is gone) ends.
 */
async function sessionRelease(c: Ctx): Promise<Map<number, Release>> {
  const out = new Map<number, Release>();
  const owned = c.pass.rows.flatMap((w) => {
    const session = itemSessionOf(w);
    return session === null ? [] : [{ w, session }];
  });
  if (!owned.length) return out;
  const live = new Map((await liveSessions(c.d.db)).map((s) => [s.id, s]));
  const pushing = new Map<number, ItemKey>();
  for (const { w, session } of owned) {
    const s = live.get(session);
    if (!s) out.set(w.id, { kind: "ended" });
    else if (s.form === "push" && w.state === "ready") pushing.set(w.id, s.item);
  }
  if (pushing.size) {
    const tasks = await liveTasksMany(c.d.db, [...pushing.values()]);
    for (const [id, item] of pushing) if (!tasks.get(`${item.repo}#${item.number}`)?.length) out.set(id, { kind: "idle", item });
  }
  return out;
}

/**
 * Parks idle ready workspaces (workspace-idle.ts) for the `waiting` requested ones that found no free slot, least recently used
 * first, less those already being parked for them. Each park checks again, after its checkpoint, that the workspace is still idle:
 * one that got a call or a running task meanwhile keeps its pod. Its capacity-freed re-check lets the next pass start a waiting one.
 */
async function yieldSlots(c: Ctx, rows: readonly WorkspaceRow[], waiting: number): Promise<void> {
  for (const id of c.state.yielding) if (!c.state.busy.has(id)) c.state.yielding.delete(id);
  const need = waiting - c.state.yielding.size;
  if (need <= 0) return;
  // Ready by the rows read after this pass's moves, not only by the pass's own read.
  const ready = new Set(rows.filter((w) => w.state === "ready").map((w) => w.id));
  const idle = await idleReady(c.d.db, c.env.id, c.now(), c.pass);
  const take = c.pass.rows.filter((w) => ready.has(w.id) && idle.has(w.id) && !c.state.busy.has(w.id)).sort((a, b) => lastActive(a) - lastActive(b)).slice(0, need);
  for (const w of take) {
    c.state.yielding.add(w.id);
    background(c, w.id, () => park(c, w.id, "another workspace waits for its slot", async () => (await idleReady(c.d.db, c.env.id, c.now())).has(w.id)));
  }
}

/** The gate's build steps on a build pod (src/task/build-check.ts), loaded here: that module reaches this one through its imports. */
const gateSteps = async (): Promise<Set<string>> => {
  const g = await import("../task/build-check.ts");
  return new Set([g.LINT_STEP, g.LICENCES_STEP, g.BUILD_CHECK_STEP]);
};

/** The pass's WaitPark, or null while workspace_wait_park is off. */
async function waitParkOf(c: Ctx): Promise<WaitPark | null> {
  const db = c.d.db;
  const cfg = await readConfig(db, [SETTINGS.workspaceWaitPark.name, SETTINGS.workspaceWaitParkGraceSec.name, SETTINGS.workspaceWaitParkWhen.name]);
  if (!cfg.workspaceWaitPark) return null;
  const graceMs = cfg.workspaceWaitParkGraceSec * 1000;
  const pressure = c.pass.rows.some((w) => w.state === "requested") || await workspaceSlotWaiters(db) > 0;
  const now = c.now();
  // Only an idle ready workspace with no bound call can be in a gate wait; a parked one is held only by its queued call.
  const idle = c.pass.rows.filter((w) => w.state === "ready" && itemSessionOf(w) !== null && !c.pass.bound.has(w.id) && now - lastCallOf(w) >= graceMs);
  const items = new Map<number, ItemKey>();
  const gate = new Map<string, { since: number; queued: boolean }>();
  if (idle.length) {
    const sessions = new Map((await liveSessions(db)).map((s) => [s.id, s.item]));
    for (const w of idle) {
      const item = sessions.get(itemSessionOf(w)!);
      if (item) items.set(w.id, item);
    }
    if (items.size) {
      const steps = await gateSteps();
      for (const [key, tasks] of await loadOpenTasks(db, [...items.values()])) {
        const open = tasks.filter((t) => steps.has(t.step));
        if (open.length) gate.set(key, { since: Math.min(...open.map((t) => Date.parse(t.queuedAt))), queued: open.some((t) => t.state === "queued") });
      }
    }
  }
  return { graceMs, when: cfg.workspaceWaitParkWhen, pressure, items, gate };
}

/** When the workspace was last used: its last call, or its arrival at ready. */
const lastCallOf = (w: WorkspaceRow): number => Math.max(Date.parse(w.state_at), w.last_call_at ? Date.parse(w.last_call_at) : 0);

/**
 * Why a ready item session's workspace parks now while its task run waits on something that does not use it, or null. The wait is
 * a gate build task on a build pod (open since `grace` or longer), or the session's model call queued for `grace` or longer with no
 * Task Runner taking it. It parks while the pool has requests waiting, or, with `pool-or-long`, when the wait is known to be long (a
 * gate build task still queued). Never while a bound call is leased (its session's tool calls run here), a call runs in the pod, a
 * background command may still run, or within `grace` of the workspace's last call.
 */
function waitParks(c: Ctx, w: WorkspaceRow, now: number, bound: "queued" | "leased" | null): string | null {
  const wp = c.waitPark;
  if (!wp || itemSessionOf(w) === null || bound === "leased" || now - lastCallOf(w) < wp.graceMs) return null;
  if (callRunning(c.pass, w.id, now) || backgroundRunning(c.pass, w, now)) return null;
  const pool = "the workspace pool has requests waiting";
  if (bound === "queued") {
    const since = c.pass.queuedSince.get(w.id);
    if (since === undefined || !Number.isFinite(since) || now - since < wp.graceMs || !wp.pressure) return null;
    return `its model call has waited ${Math.round((now - since) / 1000)} s for a Task Runner and ${pool}`;
  }
  const item = wp.items.get(w.id);
  const gate = item ? wp.gate.get(itemId(item)) : undefined;
  if (!gate || now - gate.since < wp.graceMs) return null;
  if (wp.pressure) return `its run waits for a gate build task and ${pool}`;
  if (wp.when === "pool-or-long" && gate.queued) return "its run waits for a gate build task that is still queued";
  return null;
}

/**
 * Whether a parked workspace stays parked though its bound call is queued: an item session's, while the pool has requests waiting
 * (workspace_wait_park). It comes back once a Task Runner leases the call (here, or the call's first tool call), or a session asks.
 */
const waitHolds = (c: Ctx, w: WorkspaceRow): boolean => !!c.waitPark?.pressure && itemSessionOf(w) !== null;

/** The re-check for a workspace that left its slot; nothing for one that held none (requested, parked). */
async function freed(c: Ctx, from: string): Promise<void> {
  if (POD_STATES.includes(from as WorkspaceStateName)) await workspaceFreed(c.d.db);
}

/** Runs `f` in the background as the workspace's one step in flight. */
function background(c: Ctx, id: number, f: () => Promise<void>): void {
  const p = (async () => {
    try {
      await f();
    } catch (e) {
      c.d.log(`workspace launcher: workspace ${id}: ${(e as Error).stack ?? e}`);
    } finally {
      c.state.busy.delete(id);
    }
  })();
  c.state.busy.set(id, p);
}

/** `kind` capacity: the pod found no room (never scheduled, or its create refused by the namespace's quota), which a fix session does not count as a failed start. */
async function fail(c: Ctx, w: WorkspaceRow, reason: string, kind: "capacity" | null = null): Promise<void> {
  if (!await moveWorkspace(c.d.db, w.id, [w.state as WorkspaceStateName], "failed", { error: reason.slice(0, 300), fail_kind: kind }, c.now())) return;
  c.d.log(`workspace launcher: workspace ${w.id} failed: ${reason}`);
  if (w.pod) await c.api.deletePod(c.s.namespace, w.pod).catch(() => {});
  if (w.pvc) await c.api.deletePvc(c.s.namespace, w.pvc).catch(() => {});
  await freed(c, w.state);
}

/**
 * A workspace that could not start or seed. One that is resuming (it was ready before) goes back to parked with its kept
 * volume and its checkpoint, counting the try: the launcher resumes it again while its call is live, up to RESUME_TRIES.
 * Any other fails. A volume made for this start holds nothing the checkpoint lacks and is deleted.
 */
async function giveUp(c: Ctx, w: WorkspaceRow, reason: string, kind: "capacity" | null = null): Promise<void> {
  if (!w.base_commit) return fail(c, w, reason, kind);
  const tries = w.resume_tries + 1;
  const keep = w.pvc !== null && w.volume_fresh === 0;
  const what = `${keep ? "its volume" : ""}${keep && w.checkpoint_at ? " and " : ""}${w.checkpoint_at ? "its checkpoint" : ""}` || "nothing to rebuild from";
  const error = `${reason}${tries >= RESUME_TRIES ? `; resuming failed ${tries} times, so it stays parked with ${what}` : ` (resume try ${tries} of ${RESUME_TRIES})`}`;
  if (!await moveWorkspace(c.d.db, w.id, [w.state as WorkspaceStateName], "parked", { pod: null, pvc: keep ? w.pvc : null, node: keep ? w.node : null, volume_fresh: 0, resume_tries: tries, error: error.slice(0, 300) }, c.now())) return;
  c.d.log(`workspace launcher: workspace ${w.id} back to parked: ${error}`);
  if (w.pod) await c.api.deletePod(c.s.namespace, w.pod).catch(() => {});
  if (!keep && w.pvc) await c.api.deletePvc(c.s.namespace, w.pvc).catch(() => {});
  await freed(c, w.state);
}

type Images = { appImage: string; toolchainImage: string };

/**
 * The images a workspace pod of a repo whose toolchain is `toolchain` (src/build/toolchain-choice.ts) needs, or why the
 * environment cannot start one. `defaultImage`: the runner's own (AUTOCRAFT_IMAGE).
 */
export function workspaceImages(s: KubeSettings, defaultImage: string | null, toolchain: string): Images | string {
  const appImage = s.image ?? defaultImage;
  const toolchainImage = s.toolchainImages[toolchain];
  if (!appImage) return "No AutoCraft image is known for workspace pods: set AUTOCRAFT_IMAGE on the runner or the environment's image";
  if (!toolchainImage) return `The environment has no ${toolchain} toolchain image for workspace pods`;
  return { appImage, toolchainImage };
}
/** The images of the toolchain the workspace was made with: a resume runs the toolchain its volume was seeded in. */
const imagesOf = (c: Ctx, w: Pick<WorkspaceRow, "toolchain">): Images | string => workspaceImages(c.s, c.d.defaultImage, w.toolchain);

/** Starts a requested workspace. False when the environment should wait before the next create. */
async function start(c: Ctx, w: WorkspaceRow): Promise<boolean> {
  const images = imagesOf(c, w);
  if (typeof images === "string") {
    await giveUp(c, w, images);
    return true;
  }
  // A workspace that was ready before (it has a base commit) is resuming: its pod gets a new name, and so does a volume it rebuilds on.
  const name = workspaceName(w.id, w.base_commit ? c.now().toString(36) : undefined);
  const pvc = w.pvc ?? name;
  const fresh = w.pvc ? 0 : 1;
  let ci: Partial<Pick<WorkspaceRow, "warm" | "warm_commit">> = {};
  if (w.layout === LAYOUT_CI) {
    const warm = await planWarm(c, w, fresh === 1, images.toolchainImage);
    const full = warm.use && !warm.use.cargoOnly ? warm.use : null;
    ci = { warm: JSON.stringify(warm), warm_commit: fresh ? full?.commit ?? null : w.warm_commit };
    const crates = warm.use?.cargoOnly ? `; copies CARGO_HOME from ${warm.use.key}@${warm.use.commit.slice(0, 12)} on ${warm.use.node}` : "";
    c.d.log(`workspace launcher: workspace ${w.id}: ${full ? `starts warm from ${full.key}@${full.commit.slice(0, 12)} on ${full.node} (${full.target})` : warm.why ? `starts cold: ${warm.why}${crates}` : "keeps its volume's target"}`);
  }
  if (!await moveWorkspace(c.d.db, w.id, ["requested"], "starting", { pod: name, pvc, volume_fresh: fresh, create_tries: 0, error: null, ...ci }, c.now())) return true;
  return await create(c, { ...w, state: "starting", pod: name, pvc, volume_fresh: fresh, create_tries: 0, ...ci }, images);
}

// ---- layout 2 ------------------------------------------------------------------------

const parse = <T>(s: string | null): T | null => {
  try {
    return s ? (JSON.parse(s) as T) : null;
  } catch {
    return null;
  }
};
const preparedOf = (w: Pick<WorkspaceRow, "prepared">): WorkspacePrepared | null => workspacePreparedOf(w.prepared);

/** The pod-spec part of a layout-2 row; null for layout 1, or before its gate was read. */
export function ciLayoutOf(w: WorkspaceRow): WorkspaceCiLayout | null {
  const checkout = ciCheckout(w.repo);
  const prepared = preparedOf(w);
  if (w.layout !== LAYOUT_CI || !checkout || !prepared) return null;
  return { checkout, prepared, copy: warmOf(w)?.use ?? null };
}

/**
 * Reads a requested layout-2 workspace's CI gate at its base commit, as a build's source pod does, and the sha256 of the
 * base commit's Cargo.lock from AutoCraft's clone. A failed read is tried again after PREPARE_RETRY_MS, PREPARE_TRIES times.
 */
async function prepare(c: Ctx, id: number): Promise<void> {
  const { db } = c.d;
  const w = await getWorkspace(db, id);
  if (!w || w.state !== "requested" || w.prepared !== null) return;
  try {
    const f = c.d.fetchImpl ?? fetch;
    const config = await gateConfig(db);
    const gate = await resolveGate(w.repo, w.base_sha, slugOf, config, f);
    const g = await cloneWith(w.repo, w.base_sha);
    const lock = await g.git(["cat-file", "blob", `${w.base_sha}:Cargo.lock`]);
    const p: WorkspacePrepared = {
      env: gate ? gateStepEnv(gate) : {}, checkouts: checkoutRefs(gate, config.checkouts), cacheVersion: gate?.cacheVersion ?? null,
      cargoLock: lock.code === 0 ? sha256(lock.stdout) : null,
    };
    await patchWorkspaces(db, [{ id, whereState: ["requested"], set: { prepared: JSON.stringify(p), error: null, updated_at: new Date(c.now()).toISOString() } }]);
    c.state.prepareTries.delete(id);
  } catch (e) {
    const tries = (c.state.prepareTries.get(id)?.tries ?? 0) + 1;
    const why = `The CI gate at ${w.base_sha.slice(0, 8)} could not be read: ${errText(e)}`;
    if (tries >= PREPARE_TRIES) {
      c.state.prepareTries.delete(id);
      return await giveUp(c, w, `${why} (${tries} tries)`);
    }
    c.state.prepareTries.set(id, { tries, next: c.now() + PREPARE_RETRY_MS });
    c.d.log(`workspace launcher: workspace ${id}: ${why} (try ${tries} of ${PREPARE_TRIES})`);
  }
}

/**
 * How a layout-2 workspace's target starts. A fresh volume is sized for the repository's warm version and starts from the
 * best node's version, or cold. A kept volume keeps its target.
 */
async function planWarm(c: Ctx, w: WorkspaceRow, fresh: boolean, image: string): Promise<WorkspaceWarm> {
  const { db } = c.d;
  const prev = warmOf(w);
  const key = warmKeyOf(w.repo);
  // The session's target always lives on its volume, whatever the repository's warm target says; that only decides warm or cold.
  const target: WarmTarget = fresh ? (await repoWarmTarget(db, w.repo) === "none" ? "none" : "pvc") : prev?.target === "pvc" ? "pvc" : "none";
  const storageBytes = fresh || !prev ? workspaceStorageBytes(quantity(c.s.workspaceStorage), target, await warmBytes(db, key)) : prev.storageBytes;
  const prepared = preparedOf(w);
  const checkout = ciCheckout(w.repo);
  if (!prepared || !checkout) return { target, storageBytes, use: null, why: "the workspace has no CI layout" };
  if (!fresh) return { target, storageBytes, use: null, why: null, ...(prev?.crates && { crates: prev.crates }) };
  const nodes = c.state.warm?.warmNodesFor(key) ?? [];
  const load = new Map<string, number>();
  for (const r of await liveRows(c)) {
    const n = r.node ?? warmOf(r)?.use?.node;
    if (n && r.id !== w.id) load.set(n, (load.get(n) ?? 0) + 1);
  }
  const d = chooseWarm({
    target, key, image, toolchain: c.state.warm?.toolchainOf(image) ?? null, prepared, checkout, nodes, load, memoryLimitBytes: quantity(c.s.workspaceMemoryLimit),
  });
  return { target, storageBytes, use: d.use, why: d.why };
}

/** A starting pod pinned to its warm node that the scheduler cannot place there: it starts again cold, wherever it fits. */
async function coldInstead(c: Ctx, w: WorkspaceRow, warm: WorkspaceWarm, why: string): Promise<void> {
  const name = workspaceName(w.id, c.now().toString(36));
  const { crates: _crates, ...rest } = warm;
  const next: WorkspaceWarm = { ...rest, use: null, why: `node ${warm.use?.node} had no room for it (${why})` };
  const at = new Date(c.now()).toISOString();
  if (!await patchIf(c, w, ["starting"], { pod: w.pod }, { pod: name, warm: JSON.stringify(next), warm_commit: null, create_tries: 0, pod_created_at: null, state_at: at, updated_at: at })) return;
  c.d.log(`workspace launcher: workspace ${w.id}: ${next.why}; starting cold on another node`);
  if (w.pod) await c.api.deletePod(c.s.namespace, w.pod).catch(() => {});
}

/** The row's warm plan once its volume is replaced by an empty one: nothing to copy from the old node, and no crates on the new volume. */
const lostWarm = (w: WorkspaceRow, why: string): Partial<Pick<WorkspaceRow, "warm" | "warm_commit">> => {
  const warm = warmOf(w);
  if (!warm) return {};
  const { crates: _crates, ...rest } = warm;
  return { warm: JSON.stringify({ ...rest, use: null, why } satisfies WorkspaceWarm), warm_commit: null };
};

/** A pod of the same name is still being deleted: the create is tried again once it is gone. */
class PodDeleting extends Error {}

/**
 * Creates the volume and pod of a starting workspace, counting the try. The row keeps its pod and volume names whatever
 * happens, so the sweep leaves objects a failed create may still have made. False after a failure.
 */
async function create(c: Ctx, row: WorkspaceRow, images: Images): Promise<boolean> {
  const { db } = c.d;
  let w = row;
  const ns = c.s.namespace;
  const tries = w.create_tries + 1;
  const at = new Date(c.now()).toISOString();
  await patchWorkspaces(db, [{ id: w.id, whereState: ["starting"], set: { create_tries: tries, pod_created_at: at, updated_at: at } }]);
  // A create that answered with an error may still have made the object; the name is the workspace's own.
  const conflict = (e: unknown) => e instanceof KubeError && e.status === 409;
  try {
    if (w.volume_fresh === 0 && w.pvc) {
      // The kept volume must still be there: a create would otherwise make an empty one of its name, which seeding would take for the kept tree.
      const v = (await c.api.listPvcs(ns, workspaceSelector(w.id))).find((x) => x.metadata.name === w.pvc);
      if (!v || v.metadata.deletionTimestamp) w = await freshVolume(c, w, v ? "its kept volume is being deleted" : "its kept volume is gone");
    }
    if (w.layout === LAYOUT_CI && !ciLayoutOf(w)) throw new Error("the workspace's CI layout is missing its gate");
    await c.api.createPvc(ns, workspacePvcSpec(c.s, c.env.id, w.id, w.pvc ?? undefined, warmOf(w)?.storageBytes)).catch((e: unknown) => {
      if (!conflict(e)) throw e;
    });
    effect("build-launch");
    await c.api.createPod(ns, workspacePodSpec({ s: c.s, envId: c.env.id, id: w.id, ...images, toolchain: w.toolchain, limits: limitsOf(w), pod: w.pod ?? undefined, pvc: w.pvc ?? undefined, ci: ciLayoutOf(w) ?? undefined })).catch(async (e: unknown) => {
      if (!conflict(e)) throw e;
      const old = (await c.api.listPods(ns, workspaceSelector(w.id))).find((p) => p.metadata.name === w.pod);
      if (old?.metadata.deletionTimestamp) throw new PodDeleting();
    });
    c.d.log(`workspace launcher: workspace ${w.id} (${w.repo}@${w.base_sha.slice(0, 8)}) starting on ${c.env.id}${tries > 1 ? ` (try ${tries})` : ""}`);
    return true;
  } catch (e) {
    if (e instanceof PodDeleting) {
      c.d.log(`workspace launcher: workspace ${w.id}: an earlier pod of the same name is still being deleted; creating again later`);
      return true;
    }
    // Quota, rate limits or an API error: tried again on a later pass, up to CREATE_TRIES.
    const why = `The workspace pod could not be created: ${errText(e)}`;
    c.state.backoff.set(c.env.id, c.now() + CREATE_BACKOFF_MS);
    c.d.log(`workspace launcher: workspace ${w.id}: ${why} (try ${tries} of ${CREATE_TRIES})`);
    // A ResourceQuota refuses the create with 403 Forbidden: no room in the namespace, as for a pod never scheduled.
    if (tries >= CREATE_TRIES) await giveUp(c, w, why, e instanceof KubeError && e.status === 403 ? "capacity" : null);
    else await patchWorkspaces(db, [{ id: w.id, whereState: ["starting"], set: { error: why.slice(0, 300) } }]);
    return false;
  }
}

function podFailure(pod: KPod): string {
  const st = pod.status;
  return `The workspace pod stopped${st?.reason ? ` (${st.reason}${st.message ? `: ${st.message}` : ""})` : ""}`.slice(0, 300);
}

/**
 * Why a review's own workspace is one no review will use again, or null: its job ended without ending
 * it (stopped, failed) and is not waiting to resume, or, made outside a job, it is parked with no call it resumes for (it went
 * idle, or its resumes ran out). A running or resuming job's workspace stays for that job, also parked: a pod lost before the
 * review bound its call (preempted while the tree was made ready) is resumed by the review, one lost under its call by that call.
 */
async function reviewWorkspaceDone(c: Ctx, w: WorkspaceRow): Promise<string | null> {
  const job = reviewWorkspaceJob(w);
  if (job === undefined) return null;
  if (job === null) return w.state === "parked" && !resumesFor(c, w) ? "idle" : null;
  const j = (await loadJobs(c.d.db, [job])).get(job);
  return !j || !(j.state === "running" || (j.state === "queued" && j.resumes > 0)) ? "its job is gone" : null;
}

async function advance(c: Ctx, w: WorkspaceRow, pods: KPod[]): Promise<void> {
  const now = c.now();
  const age = now - Date.parse(w.state_at);
  const done = await reviewWorkspaceDone(c, w);
  if (done) {
    if (await endWorkspace(c.d.db, w.id, now)) c.d.log(`workspace launcher: review workspace ${w.id} ended (${done})`);
    return;
  }
  const release = c.release.get(w.id);
  if (release?.kind === "ended") {
    if (await endWorkspace(c.d.db, w.id, now)) c.d.log(`workspace launcher: workspace ${w.id} ended: its item session ended`);
    return;
  }
  if (w.state === "parked") {
    const bound = resumesFor(c, w);
    if (bound === "queued" && waitHolds(c, w)) return;
    if (bound) {
      if (await resumeWorkspace(c.d.db, w.id, now)) c.d.log(`workspace launcher: workspace ${w.id} resuming for call ${w.remote_call_id} (${bound})${w.pvc ? " on its volume" : "; rebuilding from base and checkpoint"}`);
      return;
    }
    // TODO(AUTO-43): also delete parked volumes oldest first when the node's disk passes 70%, once there is a disk metric.
    // A volume whose last checkpoint failed holds the only copy of the latest work, so it stays (the row's error says why).
    if (w.pvc && age > PARKED_VOLUME_MS && w.checkpoint_error === null) {
      // The row lets go of the volume first, so a resume meanwhile starts on a new one instead of taking this one.
      if (!await patchIf(c, w, ["parked"], { pvc: w.pvc, checkpoint_error: null }, { pvc: null, node: null, updated_at: new Date(now).toISOString() })) return;
      await c.api.deletePvc(c.s.namespace, w.pvc);
      c.d.log(`workspace launcher: workspace ${w.id}: parked volume deleted after ${PARKED_VOLUME_MS / 60_000} min; the checkpoint stays`);
    } else if (!w.pvc && age > PARKED_END_MS) {
      // TODO(W7): end a parked workspace when its item closes, and keep it while the item is open.
      if (await moveWorkspace(c.d.db, w.id, ["parked"], "ended", {}, now)) c.d.log(`workspace launcher: workspace ${w.id} ended after ${PARKED_END_MS / 3600_000} h parked; the checkpoint stays`);
    }
    return;
  }
  if (!POD_STATES.includes(w.state as WorkspaceStateName)) return;
  const pod = pods.find((p) => p.metadata.name === w.pod);
  if (!pod) {
    if (w.state !== "starting") return lost(c, w, "The workspace pod disappeared (deleted, or its node went away)");
    // Not made, or gone before it started (a failed create, an old pod of the same name deleted meanwhile): create again.
    if (now - Date.parse(w.pod_created_at ?? w.state_at) < LIST_GRACE_MS) return;
    if (w.create_tries >= CREATE_TRIES) return giveUp(c, w, `The workspace pod could not be created in ${CREATE_TRIES} tries${w.error ? `: ${w.error}` : ""}`);
    const images = imagesOf(c, w);
    if (typeof images === "string") return giveUp(c, w, images);
    await create(c, w, images);
    return;
  }
  const deleting = pod.metadata.deletionTimestamp;
  if (deleting) {
    if (now - Date.parse(deleting) > STUCK_MS) return lost(c, w, "The workspace pod has been stuck in deletion (its node may be gone)");
    return;
  }
  const phase = pod.status?.phase;
  if (phase === "Unknown") {
    const since = c.state.unknownSince.get(w.id) ?? now;
    c.state.unknownSince.set(w.id, since);
    if (now - since > STUCK_MS) return lost(c, w, "The workspace pod's node stopped reporting");
    return;
  }
  c.state.unknownSince.delete(w.id);
  if (phase === "Succeeded" || phase === "Failed") {
    if (pod.status?.reason === "DeadlineExceeded") return (w.state === "ready" ? fail : giveUp)(c, w, `The workspace passed its time limit of ${Math.round(limitsOf(w).deadlineSec / 60)} min`);
    return lost(c, w, podFailure(pod));
  }

  if (w.state === "starting") {
    const statuses = [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])];
    const pull = statuses.find((x) => PULL_REASONS.has(x.state?.waiting?.reason ?? ""));
    if (pull && age > PULL_LIMIT_MS) return giveUp(c, w, `The workspace pod's container ${pull.name} could not start: ${pull.state!.waiting!.reason}${pull.state!.waiting!.message ? ` (${clean(pull.state!.waiting!.message)})` : ""}`);
    const main = pod.status?.containerStatuses?.find((x) => x.name === WS_CONTAINER);
    if (phase === "Running" && main?.ready && main.state?.running) {
      if (await moveWorkspace(c.d.db, w.id, ["starting"], "seeding", { node: pod.spec?.nodeName ?? null }, now)) {
        await recordPodPhases(c.d.db, { kind: "workspace", refId: w.id, pod: pod.metadata.name, podCreatedAt: w.pod_created_at ?? w.state_at, phases: podPhases(pod) }, c.d.log);
        background(c, w.id, () => seed(c, w.id));
      }
      return;
    }
    const sched = pod.status?.conditions?.find((x) => x.type === "PodScheduled");
    const warm = warmOf(w);
    if (warm?.use && w.volume_fresh === 1 && sched?.status === "False" && now - Date.parse(w.pod_created_at ?? w.state_at) > WARM_PLACE_MS) {
      return coldInstead(c, w, warm, clean(sched.message ?? sched.reason ?? "not scheduled"));
    }
    // A resume onto a kept volume, which local-path pins to its node (`node`): a pod that cannot go there may mean the node is gone.
    if (w.volume_fresh === 0 && w.node !== null && sched?.status === "False" && now - Date.parse(w.pod_created_at ?? w.state_at) > RESUME_PENDING_MS) {
      const gone = await volumeNodeGone(c, w.node, sched.message ?? "", now);
      if (gone && w.checkpoint_error !== null) return giveUp(c, w, `${gone}, and the last checkpoint failed (${w.checkpoint_error}): the latest work is only on its volume`);
      if (gone) return dropVolume(c, w, gone);
    }
    if (age > PENDING_LIMIT_MS) {
      const unscheduled = sched?.status === "False";
      const why = unscheduled ? clean(sched.message ?? sched.reason ?? "not scheduled") : pull ? pull.state!.waiting!.reason! : "its container did not become ready";
      return giveUp(c, w, `The workspace pod did not start within ${PENDING_LIMIT_MS / 60_000} min: ${why}`, unscheduled ? "capacity" : null);
    }
    return;
  }
  if (w.state === "seeding") {
    // Nothing in flight for a seeding row: the runner restarted while it seeded.
    if (age > SEED_LIMIT_MS) return giveUp(c, w, `Seeding took longer than ${SEED_LIMIT_MS / 60_000} min`);
    background(c, w.id, () => seed(c, w.id));
    return;
  }
  // ready
  const lastCall = lastActive(w);
  const bound = boundCall(c.pass, w);
  const waiting = waitParks(c, w, now, bound);
  if (waiting) {
    // Parked only if nothing started using it while the checkpoint ran: no call, no lease, no tool call since this look.
    const seen = w.last_call_at;
    return background(c, w.id, () => park(c, w.id, waiting, async () =>
      !await workspaceInUse(c.d.db, w.id, c.now()) && (await getWorkspace(c.d.db, w.id))?.last_call_at === seen));
  }
  if (bound === "leased" && now - lastCall > LEASE_TOUCH_MS) {
    const at = new Date(now).toISOString();
    await patchWorkspaces(c.d.db, [{ id: w.id, whereState: ["ready"], set: { last_call_at: at, updated_at: at } }]);
  } else if (!bound && (release?.kind === "idle" || now - lastCall > IDLE_PARK_MS) && !callRunning(c.pass, w.id, now) && !backgroundRunning(c.pass, w, now)) {
    if (release?.kind !== "idle") return background(c, w.id, () => park(c, w.id, `${IDLE_PARK_MS / 60_000} min without a call`));
    // A task queued while the checkpoint ran takes the workspace as it is.
    const { item } = release;
    return background(c, w.id, () => park(c, w.id, "its item has no queued or running task", async () => !(await liveTasks(c.d.db, item)).length));
  }
  const tried = c.state.checkpointTried.get(w.id) ?? 0;
  const lastCheckpoint = Math.max(Date.parse(w.state_at), w.checkpoint_at ? Date.parse(w.checkpoint_at) : 0, tried);
  // A call back in the queue after its session did work: the next session's prompt states the checkpoint's changes.
  const requeued = bound === "queued" && w.last_call_at !== null && (w.checkpoint_at === null || w.last_call_at > w.checkpoint_at) && now - tried > REQUEUE_CHECKPOINT_MS;
  // A checkpoint waits for a dependency fetch, which rewrites Cargo.lock, and for a seed call (a fix session's reseed, restore
  // or dependency fetch), which replaces the tree: the next pass takes it. (a fix session's reseed, restore or dependency fetch) replaces the tree: the next pass takes it.
  if ((now - lastCheckpoint > CHECKPOINT_EVERY_MS || requeued) && !callRunning(c.pass, w.id, now, "fetch_dependencies") && !callRunning(c.pass, w.id, now, "seed") && !callRunning(c.pass, w.id, now, UPSTREAM_CLONE_TOOL)) {
    c.state.checkpointTried.set(w.id, now);
    background(c, w.id, async () => void await checkpoint(c, w.id));
  }
}

/** The state of the call a parked workspace resumes for, while it has resumes left, or null. */
const resumesFor = (c: Ctx, w: WorkspaceRow): "queued" | "leased" | null => w.resume_tries < RESUME_TRIES ? boundCall(c.pass, w) : null;

/**
 * The CPU request of a ready workspace's pod (workspace-cpu.ts). Logs once a resize the kubelet reports it cannot apply now.
 * Lowers a raised request to the idle size when nothing in the workspace may be a heavy command: no call running, no
 * background shell command that may still run, and no shell call finished within RESIZE_HOLD_MS. The process that raised
 * it lowers it itself; this pass covers one that ended meanwhile. A background command that runs on (a dev server) keeps a
 * raise the pass found, as it keeps the workspace from parking.
 */
async function cpuPass(c: Ctx, w: WorkspaceRow, pods: KPod[]): Promise<void> {
  const pod = pods.find((p) => p.metadata.name === w.pod);
  if (!pod || pod.metadata.deletionTimestamp || pod.status?.phase !== "Running" || pod.metadata.labels?.["craft.build/workspace"] !== String(w.id)) return;
  const pending = resizePending(pod);
  if (!pending) c.state.resizeNoted.delete(w.id);
  else if (c.state.resizeNoted.get(w.id) !== pending) {
    c.state.resizeNoted.set(w.id, pending);
    c.d.log(`workspace launcher: workspace ${w.id}: its pod's CPU resize is ${pending}; its commands run at the current request`);
  }
  const requested = pod.spec?.containers?.find((x) => x.name === WS_CONTAINER)?.resources?.requests?.cpu;
  if (!requested || !(quantity(requested) > quantity(c.s.workspaceCpuRequest))) return;
  const now = c.now();
  if (workspaceCpu.busy(w.id) || callRunning(c.pass, w.id, now) || backgroundRunning(c.pass, w, now)) return;
  const lastShell = Math.max(0, ...(c.pass.calls.get(w.id)?.background ?? []).map((r) => r.finishedAt ? Date.parse(r.finishedAt) : 0));
  if (now - lastShell < RESIZE_HOLD_MS) return;
  try {
    await c.api.resizePodCpu(c.s.namespace, pod.metadata.name, WS_CONTAINER, c.s.workspaceCpuRequest);
    c.state.lowerFailed.delete(w.id);
    c.d.log(`workspace launcher: workspace ${w.id}: CPU request ${requested} lowered to ${c.s.workspaceCpuRequest}, nothing runs in it`);
  } catch (e) {
    // A pod this pass's own steps just deleted (parked, lost) needs no lowering.
    if (e instanceof KubeError && e.status === 404) return;
    const why = errText(e);
    if (c.state.lowerFailed.get(w.id) === why) return;
    c.state.lowerFailed.set(w.id, why);
    c.d.log(`workspace launcher: workspace ${w.id}: lowering its CPU request failed: ${why}`);
  }
}

/**
 * Why the node holding a kept volume is gone, or null when it may not be. Gone: the node does not exist, or has not been
 * ready for NODE_LOST_MS, or (when nodes cannot be read) the scheduler refused the pod on every node for the volume's
 * node affinity. Never for a node that is only full or tainted: the pod waits for it.
 */
async function volumeNodeGone(c: Ctx, node: string, message: string, now: number): Promise<string | null> {
  try {
    const n = await c.api.getNode(node);
    if (!n) return `its volume's node ${node} is gone`;
    const ready = n.status?.conditions?.find((x) => x.type === "Ready");
    const since = ready?.lastTransitionTime ? Date.parse(ready.lastTransitionTime) : NaN;
    if (ready && ready.status !== "True" && now - since > NODE_LOST_MS) return `its volume's node ${node} has not been ready since ${new Date(since).toISOString().slice(11, 16)}`;
    return null;
  } catch {
    // Nodes cannot be read: the scheduler's answer decides.
  }
  const m = /^0\/(\d+) nodes are available: ([^]*?)(?:preemption:|$)/.exec(message);
  if (!m) return null;
  let conflicts = 0;
  for (const x of m[2]!.matchAll(/(\d+) node\(s\) (?:had volume node affinity conflict|didn't match PersistentVolume's node affinity)/g)) conflicts += Number(x[1]);
  return Number(m[1]) > 0 && conflicts === Number(m[1]) ? "no node of the cluster can hold its volume (its node is gone)" : null;
}

/** Moves a starting workspace onto a new, empty volume, which seeding fills from the base and the checkpoint; returns the updated row. */
async function freshVolume(c: Ctx, w: WorkspaceRow, why: string): Promise<WorkspaceRow> {
  const name = workspaceName(w.id, c.now().toString(36));
  const at = new Date(c.now()).toISOString();
  const lost = lostWarm(w, why);
  if (!await patchIf(c, w, ["starting"], { pvc: w.pvc }, { pvc: name, node: null, volume_fresh: 1, updated_at: at, ...lost })) throw new Error("the workspace changed while its volume was replaced");
  c.d.log(`workspace launcher: workspace ${w.id}: ${why}; starting on a new volume rebuilt from base and ${w.checkpoint_at ? `the checkpoint of ${w.checkpoint_at}` : "no checkpoint"}${w.checkpoint_error ? ` (the last checkpoint failed: ${w.checkpoint_error})` : ""}`);
  return { ...w, pvc: name, node: null, volume_fresh: 1, ...lost };
}

/** The kept volume of a resuming workspace is lost with its node: the pod and volume are deleted and the workspace starts on a new volume. */
async function dropVolume(c: Ctx, w: WorkspaceRow, why: string): Promise<void> {
  const name = workspaceName(w.id, c.now().toString(36));
  const at = new Date(c.now()).toISOString();
  if (!await patchIf(c, w, ["starting"], { pod: w.pod, checkpoint_error: null }, { pod: name, pvc: name, node: null, volume_fresh: 1, create_tries: 0, pod_created_at: null, updated_at: at, ...lostWarm(w, why) })) return;
  c.d.log(`workspace launcher: workspace ${w.id}: ${why}; rebuilding on a new volume from base and ${w.checkpoint_at ? `the checkpoint of ${w.checkpoint_at}` : "no checkpoint"}`);
  if (w.pod) await c.api.deletePod(c.s.namespace, w.pod).catch(() => {});
  if (w.pvc) await c.api.deletePvc(c.s.namespace, w.pvc).catch(() => {});
}

/** The pod went away. A ready workspace keeps its volume and checkpoint (parked, for a resume); an earlier one gives up. */
async function lost(c: Ctx, w: WorkspaceRow, reason: string): Promise<void> {
  if (w.state !== "ready") return giveUp(c, w, reason);
  if (!await moveWorkspace(c.d.db, w.id, ["ready"], "parked", { pod: null, error: reason.slice(0, 300) }, c.now())) return;
  c.d.log(`workspace launcher: workspace ${w.id} parked: ${reason}`);
  if (w.pod) await c.api.deletePod(c.s.namespace, w.pod).catch(() => {});
  await freed(c, w.state);
}

// ---- seeding ---------------------------------------------------------------------

/** The tar of `sha` from AutoCraft's clone of `repo`, fetching the commit first when the clone lacks it. Refuses sources over `maxBytes`. */
export async function sourceArchive(repo: string, sha: string, maxBytes = MAX_SOURCE_BYTES): Promise<{ bytes: number; open: () => AsyncIterable<Buffer> }> {
  const g = await cloneWith(repo, sha);
  // The tar's size from the tree: a 512-byte header per entry and each blob padded to 512 bytes.
  let bytes = 1024;
  for (const e of (await g.must(["ls-tree", "-r", "-t", "-l", "-z", sha])).split("\0")) {
    const m = /^\d+ \w+ [0-9a-f]+ +(\d+|-)\t/.exec(e);
    if (m) bytes += 512 + (m[1] === "-" ? 0 : Math.ceil(Number(m[1]) / 512) * 512);
  }
  if (bytes > maxBytes) throw new Error(`the source of ${repo}@${sha.slice(0, 8)} is ${Math.round(bytes / 1024 ** 2)} MiB, over the ${maxBytes / 1024 ** 2} MiB limit`);
  const env = { ...process.env, ...GIT_ENV, ...gitDirEnv(g.dir) };
  return {
    bytes,
    open: async function* () {
      const p = spawn("git", [...HARDENING, "archive", "--format=tar", sha], { env, stdio: ["ignore", "pipe", "ignore"] });
      const closed = new Promise<number | null>((ok) => {
        p.on("close", (code) => ok(code));
        p.on("error", () => ok(null));
      });
      try {
        for await (const chunk of p.stdout) yield chunk as Buffer;
        if (await closed !== 0) throw new Error("git archive failed");
      } finally {
        if (p.exitCode === null) p.kill();
      }
    },
  };
}

/** AutoCraft's clone of `repo`, with `sha` fetched (as refs/workspace/<ref>) when it lacks it. */
async function cloneWith(repo: string, sha: string, ref = "base"): Promise<Git> {
  const g = new Git(exec, fixupDir(), repo);
  await g.init();
  if ((await g.git(["cat-file", "-e", `${sha}^{commit}`])).code !== 0) {
    await g.must(["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", `https://github.com/${ownerOf(repo)}/${repo}.git`, `+${sha}:refs/workspace/${ref}`]);
  }
  return g;
}

/**
 * The base commit's files that differ from the warm commit's, with the deleted-file rule of a build pod's list
 * (warm-copy.ts changedFrom), from AutoCraft's clone.
 */
export async function warmChanges(repo: string, warmCommit: string, base: string): Promise<{ files: string[] | null; dirs?: string[] }> {
  const g = await cloneWith(repo, base);
  if ((await g.git(["cat-file", "-e", `${warmCommit}^{commit}`])).code !== 0) await cloneWith(repo, warmCommit, "warm");
  const tree = parseLsTree(await g.must(["ls-tree", "-r", "-z", "--full-tree", warmCommit]));
  const head = parseLsTree(await g.must(["ls-tree", "-r", "-z", "--full-tree", base]));
  const dirs = new Set<string>();
  for (const p of head.keys()) for (let i = p.indexOf("/"); i > 0; i = p.indexOf("/", i + 1)) dirs.add(p.slice(0, i));
  return changedFrom(tree, head, (d) => dirs.has(d));
}

/**
 * Whether the Cargo.lock files of `to` differ from those of `from`, read in AutoCraft's clone; with `from` null, whether `to` has
 * any. A clone that cannot tell counts as a difference.
 */
export async function cargoLocksDiffer(repo: string, from: string | null, to: string): Promise<boolean> {
  try {
    const g = await cloneWith(repo, to);
    if (from === null) return (await g.must(["ls-tree", "-r", "-z", "--name-only", to])).split("\0").some((p) => p === "Cargo.lock" || p.endsWith("/Cargo.lock"));
    if ((await g.git(["cat-file", "-e", `${from}^{commit}`])).code !== 0) await cloneWith(repo, from, "warm");
    return (await g.git(["diff", "--quiet", from, to, "--", "Cargo.lock", ":(glob)**/Cargo.lock"])).code !== 0;
  } catch {
    return true;
  }
}

/** The base commit `ws untar` made, or null when it failed. */
const untarCommit = (r: WsCallResult): string | null => (r.header?.kind === "ok" && /^[0-9a-f]{40}$/.test(r.header.fields[0] ?? "") ? r.header.fields[0]! : null);

async function seed(c: Ctx, id: number): Promise<void> {
  const { db } = c.d;
  const w = await getWorkspace(db, id);
  if (!w || w.state !== "seeding") return;
  const deadline = Date.parse(w.state_at) + SEED_LIMIT_MS;
  if (w.base_commit && w.volume_fresh === 0) return await seedKept(c, w, w.base_commit, deadline);
  try {
    // A volume made for this start: an earlier seed cut off by a restart may be wiped.
    const src = await sourceArchive(w.repo, w.base_sha);
    const untar = async () => await execWs(db, c.api, id, ["untar"], { tool: "seed", args: { repo: w.repo, sha: w.base_sha, bytes: src.bytes }, stdin: src.open(), timeoutMs: Math.max(10_000, deadline - c.now()) }, c.now);
    let r = await untar();
    if (r.header?.kind === "error" && r.header.code === "conflict") {
      // An earlier seed was cut off (a restart): start again from an empty tree. In layout 2 /work/src links to the checkout,
      // whose `target` is a mount point that stays.
      const find = w.layout === LAYOUT_CI ? ["find", "/work/src/", "-mindepth", "1", "-maxdepth", "1", "!", "-name", "target", "-exec", "rm", "-rf", "--", "{}", "+"] : ["find", "/work/src", "-mindepth", "1", "-delete"];
      const wipe = await execWs(db, c.api, id, ["run", "300", "--", ...find], { tool: "seed", args: { wipe: true }, timeoutMs: 310_000 }, c.now);
      if (wipe.header?.kind !== "status" || wipe.header.exit !== 0) throw new Error(`could not empty /work/src: ${describeHeader(wipe.header)}`);
      r = await untar();
    }
    const commit = untarCommit(r);
    if (!commit) throw new Error(`ws untar: ${r.error ?? describeHeader(r.header)}${r.stderr ? `: ${r.stderr.trim().split("\n").pop()}` : ""}`);
    // Before the checkpoint: the files it changes get newer mtimes when it applies.
    const ci = w.layout === LAYOUT_CI ? await seedCi(c, w, deadline) : {};
    const applied = w.base_commit ? await applyCheckpoint(c, id) : false;
    const restored = !w.base_commit ? null : applied && w.checkpoint_at ? `checkpoint ${w.checkpoint_at}` : "empty";
    await memberOptLevel(c, id);
    const at = new Date(c.now()).toISOString();
    if (await moveWorkspace(db, id, ["seeding"], "ready", { base_commit: commit, volume_fresh: 0, resume_tries: 0, ...(restored && { restored, restored_at: at }), ...ci }, c.now())) {
      await recordPodPhases(db, { kind: "workspace", refId: id, pod: w.pod ?? "", podCreatedAt: w.pod_created_at ?? w.state_at, phases: [{ phase: SEEDED_PHASE, startedAt: at, endedAt: null }] }, c.d.log);
      c.d.log(`workspace launcher: workspace ${id} ${w.base_commit ? `rebuilt from base and ${applied ? `the checkpoint of ${w.checkpoint_at}` : "no checkpoint"}` : "ready"} (base ${commit.slice(0, 8)})`);
      await workspaceReady(db, w.repo);
    }
  } catch (e) {
    await giveUp(c, w, `Seeding failed: ${errText(e)}`);
  }
}

/**
 * Has the session's own builds compile the repository's crates at opt-level 0 (memberOptConfig): reads the workspace
 * members with `cargo metadata` in the pod and writes the config into its CARGO_HOME, which a kept volume keeps. A tree
 * without a cargo workspace, or a CARGO_HOME config it did not write, is left as it is; nothing here fails the seed.
 */
async function memberOptLevel(c: Ctx, id: number): Promise<void> {
  const { db } = c.d;
  try {
    const meta = await execInWorkspace(db, c.api, id, ["cargo", "metadata", "--no-deps", "--offline", "--format-version", "1", "--manifest-path", `${SRC_ROOT}/Cargo.toml`], { maxOut: 16 * 1024 ** 2, timeoutMs: 60_000 });
    const config = meta.exitCode === 0 && !meta.truncated ? memberOptConfig(meta.stdout.toString("utf8")) : null;
    if (!config) return;
    const r = await execInWorkspace(db, c.api, id, ["sh", "-c", MEMBER_OPT_SH, "member-opt", MEMBER_OPT_MARK], { stdin: Buffer.from(config), maxOut: 4096, timeoutMs: 30_000 });
    if (r.exitCode !== 0) c.d.log(`workspace launcher: workspace ${id}: its own crates keep the dev profile's opt-level (${r.exitCode === 3 ? "CARGO_HOME has a config of its own" : `the config was not written: exit ${r.exitCode}`})`);
  } catch (e) {
    c.d.log(`workspace launcher: workspace ${id}: its own crates keep the dev profile's opt-level: ${errText(e)}`);
  }
}

/**
 * Seeding a resume onto a kept volume: the volume holds the tree and every change since the last checkpoint, so it is only
 * checked for the base commit, never seeded or wiped. An unclear answer is asked again until SEED_LIMIT_MS; a volume
 * without the base commit, or no answer in time, sends the workspace back to parked with the volume as it is.
 */
async function seedKept(c: Ctx, w: WorkspaceRow, base: string, deadline: number): Promise<void> {
  const { db } = c.d;
  let why = "no answer";
  for (let i = 0; i < SEED_LIMIT_MS / KEPT_RETRY_MS; i++) {
    try {
      const r = await execWs(db, c.api, w.id, ["run", "60", "--", "git", "cat-file", "-e", `${base}^{commit}`], { tool: "seed", args: { resume: "check" }, timeoutMs: 70_000 }, c.now);
      if (r.header?.kind === "status" && r.header.state === "exited") {
        if (r.header.exit !== 0) return await giveUp(c, w, `The kept volume does not hold the base commit ${base.slice(0, 8)} (git exit ${r.header.exit}); the volume is left as it is`);
        const at = new Date(c.now()).toISOString();
        if (await moveWorkspace(db, w.id, ["seeding"], "ready", { resume_tries: 0, restored: "kept", restored_at: at }, c.now())) {
          await recordPodPhases(db, { kind: "workspace", refId: w.id, pod: w.pod ?? "", podCreatedAt: w.pod_created_at ?? w.state_at, phases: [{ phase: SEEDED_PHASE, startedAt: at, endedAt: null }] }, c.d.log);
          c.d.log(`workspace launcher: workspace ${w.id} resumed on its volume`);
          await workspaceReady(db, w.repo);
        }
        return;
      }
      why = r.error ?? describeHeader(r.header);
    } catch (e) {
      why = errText(e);
    }
    if (c.now() + KEPT_RETRY_MS >= deadline || (await getWorkspace(db, w.id))?.state !== "seeding") break;
    await new Promise((r) => setTimeout(r, KEPT_RETRY_MS));
  }
  const now = await getWorkspace(db, w.id);
  if (now?.state === "seeding") await giveUp(c, now, `The kept volume could not be checked: ${why}`);
}

/** Seeding's layout-2 part on a fresh volume: the gate's checkouts, then the outcome of the warm copy and the checkout's mtimes. */
async function seedCi(c: Ctx, w: WorkspaceRow, deadline: number): Promise<Partial<Pick<WorkspaceRow, "warm" | "warm_commit">>> {
  const prepared = preparedOf(w);
  if (!prepared) throw new Error("the workspace's CI layout is missing its gate");
  for (const x of prepared.checkouts) if (x.ref) await putExt(c, w.id, x.repo, x.ref, deadline);
  const warm = warmOf(w);
  return warm ? await warmDone(c, w, warm, true) : {};
}

const EXT_SH = 'set -e; d=/work/ext/$1; find "$d" -mindepth 1 -delete; tar -x -f "/work/.ws/$1.tar" -C "$d" --no-same-owner --no-same-permissions; rm -f "/work/.ws/$1.tar"';

/** Copies a checkout the CI gate mounts at `ref` from AutoCraft's clone into the volume's `ext/<name>`. */
async function putExt(c: Ctx, id: number, name: string, ref: string, deadline: number): Promise<void> {
  const { db } = c.d;
  const src = await sourceArchive(name, ref, EXT_ARCHIVE_MAX_BYTES);
  const left = () => Math.max(10_000, deadline - c.now());
  const put = await execWs(db, c.api, id, ["put", `/work/.ws/${name}.tar`], { tool: "seed", args: { ext: name, ref, bytes: src.bytes }, stdin: src.open(), timeoutMs: left() }, c.now);
  if (put.header?.kind !== "ok") throw new Error(`${name} could not be copied in: ${put.error ?? describeHeader(put.header)}`);
  const r = await execWs(db, c.api, id, ["run", "300", "--", "sh", "-c", EXT_SH, "ext", name], { tool: "seed", args: { ext: name, unpack: true }, timeoutMs: 310_000 }, c.now);
  if (r.header?.kind !== "status" || r.header.state !== "exited" || r.header.exit !== 0) throw new Error(`${name} could not be unpacked (${r.error ?? describeHeader(r.header)})`);
}

/** The row's `warm` with seeding's note (and `more`), and its `warm_commit`. */
type WarmDone = (note: string, commit: string | null, more?: Pick<WorkspaceWarm, "crates">) => Partial<Pick<WorkspaceRow, "warm" | "warm_commit">>;

/**
 * What warm-copy did in the current pod (its mark on the volume), as the row's note: the copy's size and time, or why it
 * started cold. With `mtimes` (a fresh checkout) it then sets the checkout's mtimes against the warm commit: every file old
 * and the changed ones new when the version is trimmed and the list is known, else every file new.
 */
async function warmDone(c: Ctx, w: WorkspaceRow, warm: WorkspaceWarm, mtimes: boolean): Promise<Partial<Pick<WorkspaceRow, "warm" | "warm_commit">>> {
  const { db } = c.d;
  const at = new Date(c.now()).toISOString();
  const done: WarmDone = (note, commit, more) => {
    c.d.log(`workspace launcher: workspace ${w.id}: ${note}`);
    return { warm: JSON.stringify({ ...warm, ...more, note, at } satisfies WorkspaceWarm), warm_commit: commit };
  };
  const use = warm.use;
  if (!use) return done(warm.why ? `started cold: ${warm.why}` : "kept its volume's target", mtimes ? null : w.warm_commit);
  if (use.cargoOnly) return await cratesDone(c, w, warm, use, done);
  const raw = await execInWorkspace(db, c.api, w.id, ["cat", `/work/${COPY_MARK_FILE}`], { maxOut: 4096, timeoutMs: 30_000 });
  const mark = raw.exitCode === 0 ? parse<CopyMark>(raw.stdout.toString("utf8")) : null;
  if (mark?.state !== "done" || mark.commit !== use.commit) return done(`started cold: ${mark?.why ?? "the warm copy left no result"}`, null);
  let how = "";
  if (mtimes) {
    const ch = mark.trimmed ? await warmChanges(w.repo, use.commit, w.base_sha).catch((e: Error) => ({ error: errText(e) })) : null;
    let list = ch && "files" in ch && ch.files ? { files: ch.files, dirs: ch.dirs ?? [] } : null;
    if (list) {
      const put = async (file: string, paths: string[]) => {
        const r = await execWs(db, c.api, w.id, ["put", file], { tool: "seed", args: { warm: "changed", paths: paths.length }, stdin: Buffer.from(paths.join("\0")), timeoutMs: 120_000 }, c.now);
        if (r.header?.kind !== "ok") throw new Error(`the changed-file list could not be copied in: ${r.error ?? describeHeader(r.header)}`);
      };
      try {
        await put(WARM_CHANGED_FILES, list.files);
        await put(WARM_CHANGED_DIRS, list.dirs.map((d) => d || "."));
      } catch (e) {
        list = null;
      }
    }
    const mode = list ? "list" : "all";
    const r = await execWs(db, c.api, w.id, ["run", "600", "--", "sh", "-c", WARM_MTIMES_SH, "mtimes", mode], { tool: "seed", args: { warm: "mtimes", mode }, timeoutMs: 610_000 }, c.now);
    if (r.header?.kind !== "status" || r.header.state !== "exited" || r.header.exit !== 0) throw new Error(`the checkout's mtimes could not be set (${r.error ?? describeHeader(r.header)})`);
    how = list ? `; ${list.files.length} files changed since ${use.commit.slice(0, 12)}`
      : `; every file counts as changed (${!mark.trimmed ? "the version may hold units its build did not check" : ch && "error" in ch ? `no list of changed files: ${ch.error}` : "too many files changed"})`;
  }
  return done(`warm copy ${((mark.bytes ?? use.bytes) / 1e9).toFixed(1)} GB in ${Math.round(mark.secs ?? 0)} s from ${use.key}@${use.commit.slice(0, 12)} on ${use.node} (${use.target === "pvc" ? "volume" : "memory"})${how}`, use.commit);
}

/**
 * The outcome of a copy of CARGO_HOME only (the target started cold): its mark on the volume names the version it copied, which
 * the row keeps as `crates` when it was built with the workspace's toolchain, so the seed's fetch runs only when the base
 * commit's Cargo.lock files differ from that version's.
 */
async function cratesDone(c: Ctx, w: WorkspaceRow, warm: WorkspaceWarm, use: WarmUse, done: WarmDone): Promise<Partial<Pick<WorkspaceRow, "warm" | "warm_commit">>> {
  const raw = await execInWorkspace(c.d.db, c.api, w.id, ["cat", `/work/${CARGO_MARK_FILE}`], { maxOut: 4096, timeoutMs: 30_000 });
  const mark = raw.exitCode === 0 ? parse<{ commit?: string }>(raw.stdout.toString("utf8")) : null;
  const cold = `started cold: ${warm.why ?? "the target has no warm version"}`;
  if (mark?.commit !== use.commit) return done(`${cold}; CARGO_HOME was not copied from ${use.key}@${use.commit.slice(0, 12)}`, null);
  // A version of another toolchain still saves the downloads, but the seed's fetch runs anyway: only `crates` skips it.
  return done(`${cold}; CARGO_HOME copied from ${use.key}@${use.commit.slice(0, 12)} on ${use.node}`, null, use.sameToolchain ? { crates: use.commit } : {});
}

/** Applies the stored checkpoint to a rebuilt tree; false when there is none. Throws when it does not apply. */
async function applyCheckpoint(c: Ctx, id: number): Promise<boolean> {
  const { db } = c.d;
  const diff = await getCheckpoint(db, id);
  if (!diff?.length) return false;
  const put = await execWs(db, c.api, id, ["put", RESUME_FILE], { tool: "seed", args: { resume: "checkpoint", bytes: diff.length }, stdin: Buffer.from(diff), timeoutMs: 120_000 }, c.now);
  if (put.header?.kind !== "ok") throw new Error(`the checkpoint could not be copied in: ${put.error ?? describeHeader(put.header)}`);
  const r = await execWs(db, c.api, id, ["run", "300", "--", "git", "apply", "--binary", "--whitespace=nowarn", RESUME_FILE], { tool: "seed", args: { resume: "apply" }, timeoutMs: 310_000 }, c.now);
  if (r.header?.kind !== "status" || r.header.state !== "exited" || r.header.exit !== 0) {
    throw new Error(`the checkpoint does not apply (${r.error ?? describeHeader(r.header)})${r.output.trim() ? `: ${clean(r.output.trim().split("\n").pop())}` : ""}`);
  }
  return true;
}

// ---- checkpoints and parking -------------------------------------------------------

/**
 * Stores the workspace's diff against its base commit. Problems are recorded on the row and never fail the workspace; false then,
 * and when nothing was stored. Both writes hold only while the row is at the tree the diff was read from: a reseed or a restore
 * meanwhile (a new base commit or restored_at) makes the diff stale.
 */
async function checkpoint(c: Ctx, id: number): Promise<boolean> {
  const { db } = c.d;
  const w = await getWorkspace(db, id);
  if (w?.state !== "ready" || !w.base_commit) return false;
  const same = { base_commit: w.base_commit, restored_at: w.restored_at };
  // While checkpoint_error is set the volume holds work no checkpoint has, so it is not deleted with time or dropped with a lost node.
  const problem = async (why: string) => {
    await patchWorkspaces(db, [{ id, whereState: ["ready"], where: same, set: { error: `checkpoint: ${why}`.slice(0, 300), checkpoint_error: why.slice(0, 300), updated_at: new Date(c.now()).toISOString() } }]);
    c.d.log(`workspace launcher: workspace ${id}: checkpoint: ${why}`);
    return false;
  };
  try {
    const r = await execWs(db, c.api, id, ["run", "300", "--", "sh", "-c", CHECKPOINT_SH, "checkpoint", w.base_commit], { tool: "checkpoint", timeoutMs: 310_000 }, c.now);
    if (r.header?.kind !== "status" || r.header.state !== "exited" || r.header.exit !== 0) {
      return await problem(`the diff failed (${r.error ?? describeHeader(r.header)})${r.output.trim() ? `: ${clean(r.output.trim().split("\n").pop())}` : ""}`);
    }
    const raw = await execInWorkspace(db, c.api, id, ["head", "-c", String(MAX_CHECKPOINT_BYTES + 1), CHECKPOINT_FILE], { maxOut: MAX_CHECKPOINT_BYTES + 1, timeoutMs: 120_000 });
    if (raw.exitCode !== 0) return await problem(`the diff could not be read (${raw.error ?? `exit ${raw.exitCode}`})`);
    if (raw.stdout.length > MAX_CHECKPOINT_BYTES) return await problem(`the diff is over ${MAX_CHECKPOINT_BYTES / 1024 ** 2} MiB; the previous checkpoint is kept`);
    const at = new Date(c.now()).toISOString();
    return await patchWorkspaces(db, [{ id, whereState: ["ready"], where: same, set: { checkpoint: raw.stdout, checkpoint_at: at, checkpoint_error: null, error: null, updated_at: at } }]) > 0;
  } catch (e) {
    return await problem(errText(e));
  }
}

async function park(c: Ctx, id: number, why: string, still?: () => Promise<boolean>): Promise<void> {
  const saved = await checkpoint(c, id);
  if (still && !await still()) return;
  if (!saved) c.d.log(`workspace launcher: workspace ${id}: parking without a new checkpoint; its volume is kept until one succeeds`);
  const w = await getWorkspace(c.d.db, id);
  if (w?.state !== "ready") return;
  if (!await moveWorkspace(c.d.db, id, ["ready"], "parked", { pod: null }, c.now())) return;
  if (w.pod) await c.api.deletePod(c.s.namespace, w.pod).catch((e: Error) => c.d.log(`workspace launcher: delete pod ${w.pod}: ${e.message}`));
  c.d.log(`workspace launcher: workspace ${id} parked: ${why}`);
  await freed(c, "ready");
}
