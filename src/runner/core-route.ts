// Task Runner routing for core tasks (design 3.1, "Where the model runs"), in one place: `runnerRoute` says what a queued
// task of an item waits for (the facts), `routeTasks` binds queued tasks to logins in claim order (the claim), and
// `giveBackCheck` says when a bound call's runner can no longer take it. Every task goes to a shared runner first. A person's
// own `do`: a change to a runner whose user's settings take fix-up work unasked (not Manual only, repos and items fit), in one of
// its slots, counting toward its Max calls at once; their question (a read-only `do`) to another user's free Interactive slot under
// the same repo, item and Manual only rules (as the model reading and Discord calls), never for a quiet pull request; then to their
// own runner, in its own lane. Any other
// task goes first to a runner whose user opted in for the repo, the task kind and the item; a task a person asked for, started or
// approved goes, when no such runner has room, to the runner of who asked for it, else the approver's or starter's; never to a runner that did not opt in. A task next() starts with a `routeAs` kind (the automatic autorepin, a `do`) counts as that kind for the opt-in. A login takes a task only through a runner of a maintainer or operator that reports ready, is claiming (a live lease or
// a recent empty claim), runs the claude harness (every turn is a workspace session), offers the models the task needs and whose
// harness login is not about to refresh; and only while its free slots, less every lease it holds and the runs bound to it that
// are about to make a call, leave room.
import type { Db } from "../db/index.ts";
import { AUTO_RULE, automatic, itemId, mergeApproved, onMergePath, personOf, type ItemKey, type ItemRow, type RouteRow, type RunnerFacts, type RunnerWhy, type Talk } from "../item/contract.ts";
import { HARNESS_KINDS, pushesOf, type Task, type TaskKind, type TaskScope } from "../task/contract.ts";
import { taskPromptId } from "../task/kinds/prompt-text.ts";
import { loadPermissionDenials } from "../data/access/index.ts";
import { countQueuedInteractive, loadRunnerSnapshot, noteDrops, STATUS_FRESH_MS, type CoolRunner, type UserSettings } from "../data/runners/index.ts";
import { loadQuiet } from "../data/security/index.ts";
import type { RunnerRow, RunnerSnapshot } from "../data/runners/types.ts";
import { liveRunLanes, queuedRouteCands } from "../data/task/index.ts";
import { loadItemRow } from "../data/item/index.ts";
import { loadTrackedRepos, readConfig } from "../data/control/index.ts";
import { ensurePrompts } from "../data/prompts/index.ts";
import { claudePromptOf } from "../prompts/index.ts";
import { acceptedModels, tierOfModel } from "../remote/mode.ts";
import type { Tier } from "../remote/protocol.ts";
import { canWriteOf, freeSlotsOf, freshReady, isActive, settingsOf, takesCalls, tiersOf } from "../remote/view.ts";
import { fixRedMainCovers } from "../remote/fix-red-main.ts";
import { skipsIn, taskChoiceOf } from "../remote/my-tasks.ts";
import { questionSlotsOf } from "../remote/interactive-slots.ts";
import { outsideJob } from "./job-scope.ts";

const lower = (s: string) => s.toLowerCase();
const person = (login: string | undefined | null): login is string => !!login && login !== AUTO_RULE;

/** The person whose runner a task of the row goes to first: the approver, else the starter; never the automatic rule. */
const firstLogin = (row: Pick<ItemRow, "approved" | "started">): string | null => personOf(row);

/**
 * What the routing reads: the runners, the accepted model families, and the core runs each login holds that are about to make a
 * call without a lease yet, in its slots (`pending`) and on its Interactive slots (`interactivePending`: other people's questions).
 */
export type RouteView = { snapshot: RunnerSnapshot; accepted: Record<Tier, string[]>; pending: Map<string, number>; interactivePending: Map<string, number>; now: number };

/**
 * The runners, the accepted models and the runs about to take a slot of each login: a live run whose current call is queued and not
 * yet leased, whose workspace is ready before its first call, or claimed in the last few minutes with neither (liveRunLanes `calling`). Max calls at once bounds model calls: a
 * leased call counts among the leases, and a run that waits for its workspace or works between calls (a build, a check, a push)
 * takes no slot; the lease (src/remote/calls.ts) stays the hard cap. A person's own `do` on their own runner runs in its own lane
 * and takes no slot.
 */
export async function loadRouteView(db: Db, nowMs: number): Promise<RouteView> {
  const [snapshot, accepted, runs] = await db.together(() => Promise.all([
    loadRunnerSnapshot(db, nowMs, { started: async () => ({ live: [], prs: [] }), denials: loadPermissionDenials }),
    acceptedModels(db),
    liveRunLanes(db, nowMs),
    ensurePrompts(db),
  ]));
  return { snapshot, accepted, ...pendingOf(runs), now: nowMs };
}

/** A live run as the routing counts it (liveRunLanes). */
export type LiveRunLane = Parameters<typeof runLane>[0] & { login: string; calling: boolean };

/** The runs of each login about to make a call, in its slots and on its Interactive slots (loadRouteView). Pure. */
export function pendingOf(runs: readonly LiveRunLane[]): Pick<RouteView, "pending" | "interactivePending"> {
  const pending = new Map<string, number>(), interactivePending = new Map<string, number>();
  for (const r of runs) {
    const lane = runLane(r, r.login);
    if (lane === "own" || !r.calling) continue;
    const m = lane === "interactive" ? interactivePending : pending;
    m.set(lower(r.login), (m.get(lower(r.login)) ?? 0) + 1);
  }
  return { pending, interactivePending };
}

// ---- what a task needs, and whether a login's runners give it ------------------------------------------------------------------

/** The model tiers a task's calls need on one login: its kind's prompt first, then the gate's push check for a pushing task. */
export function tiersFor(kind: TaskKind, scope: TaskScope | null): Tier[] {
  const id = taskPromptId({ kind, scope });
  if (!id) return [];
  const tiers = new Set<Tier>([tierOfModel(claudePromptOf(id).models[0]!)]);
  if (pushesOf(kind, scope)) tiers.add(tierOfModel(claudePromptOf("task.push-check").models[0]!));
  return [...tiers];
}

/**
 * `room`: the slots a task may take now; `idle`: of them, those free now rather than held by a background call it goes past.
 * `fault`: the credentials whose own state is the reason (offline, not ready, quota-held, not claiming), not yet cooling off; a
 * give-back for that reason counts toward their cool-off (giveBackCheck).
 */
type LoginState = { ok: true; room: number; idle: number } | { ok: false; why: RunnerWhy; offlineSince?: string; fault?: CoolRunner[] };

/** Where a login's runners take the task: their slots (or own lane), or their user's Interactive slots. */
type Lane = "slots" | "interactive";

/**
 * Whether the login's runners can take a task needing `tiers` (the first is its turn's) on `repo` now, and the room they have
 * for it; else the first reason in the order a person fixes them: offline, not ready (cooling off, quota-held, its harness
 * login about to refresh, or reporting but not claiming), no claude runner with a model of each needed tier (a turn is a
 * workspace session, which only the claude harness leases: src/remote/calls.ts leaseOne), or every slot taken. On the
 * `interactive` lane only runners that run an interactive lane (HelperStatus.interactiveLane) count, and the room is the user's
 * Interactive slots for questions (questionSlotsOf: the number they set, else 1 on a shared runner), less their interactive leases
 * and the questions bound to them without one. `person`: the task is a person's work (asked for, started or approved), which goes
 * past the background calls a slot runs (freeSlotsOf `past`): its bound call takes that slot next. Automatic work waits for a free slot. Pure.
 */
function loginState(v: RouteView, login: string, repo: string, tiers: readonly Tier[], lane: Lane = "slots", person = false): LoginState {
  const s = v.snapshot, key = lower(login), now = v.now;
  const mine = s.runners.filter((r) => lower(r.login) === key && takesCalls(r));
  const fresh = mine.filter((r) => r.reportedAt !== null && r.reportedAt >= now - STATUS_FRESH_MS);
  // Only the claude harness runs turns, the calls a give-back returns.
  const fault = (rs: RunnerRow[]): CoolRunner[] => rs.filter((r) => r.harness === "claude" && !s.cooled.has(r.tokenId)).map((r) => ({ tokenId: r.tokenId, login: r.login }));
  if (!fresh.length) {
    const seen = mine.flatMap((r) => (r.reportedAt ? [r.reportedAt] : []));
    return { ok: false, why: "offline", fault: fault(mine), ...(seen.length && { offlineSince: new Date(Math.max(...seen)).toISOString() }) };
  }
  if (!canWriteOf(s)(login, repo)) return { ok: false, why: "not-ready" };
  const ready = fresh.filter((r) => freshReady(s, r, now));
  if (!ready.length) {
    const why = fresh.some((r) => s.cooled.has(r.tokenId)) ? "not-ready" : fresh.some((r) => r.readiness === "quota-held") ? "quota-held" : fresh.some((r) => r.readiness === "login-refresh") ? "login-refresh" : "not-ready";
    return { ok: false, why, ...(why !== "login-refresh" && { fault: fault(fresh) }) };
  }
  // A harness login that renews soon leaves every core turn (an hour's limit) for after its refresh (src/remote/view.ts LOGIN_CUT_MIN_MS).
  const roomy = ready.filter((r) => (r.loginRenewsAt ?? 0) <= now);
  if (!roomy.length) return { ok: false, why: "login-refresh" };
  const active = roomy.filter((r) => isActive(r, now));
  if (!active.length) return { ok: false, why: "not-ready", fault: fault(roomy) };
  const offers = (r: RunnerRow, t: Tier) => tiersOf(r.models, v.accepted).has(t);
  const able = active.filter((r) => r.harness === "claude");
  const turn = tiers[0];
  const takers = turn ? able.filter((r) => offers(r, turn)) : able;
  if (!takers.length || tiers.some((t) => !able.some((r) => offers(r, t)))) return { ok: false, why: "no-model" };
  if (lane === "interactive") {
    const slots = questionSlotsOf(settingsOf(s, login));
    if (slots <= 0 || !takers.some((r) => r.interactiveLane === true)) return { ok: false, why: "not-opted-in" };
    const used = (s.leasedByLogin.get(key)?.interactive ?? 0) + (v.interactivePending.get(key) ?? 0);
    return slots - used > 0 ? { ok: true, room: slots - used, idle: slots - used } : { ok: false, why: "busy" };
  }
  const pending = v.pending.get(key) ?? 0;
  const slotsFree = (past: boolean, max = true) => takers.reduce((n, r) => n + freeSlotsOf(r, { past, max }), 0);
  const roomOf = (past: boolean) => slotsFree(past) - pending;
  const room = roomOf(person);
  if (room > 0) return { ok: true, room, idle: roomOf(false) };
  // The runners have free slots, but each one's own Max calls at once is used up by calls and runs about to make one.
  return { ok: false, why: slotsFree(person, false) - pending > 0 ? "at-limit" : "busy" };
}

/** Every slot the task could take is in use, or its runners' Max calls at once are: a slot frees in time. */
const full = (why: RunnerWhy | undefined): boolean => why === "busy" || why === "at-limit";

/**
 * Whether a user's Task Runner settings let their runners take the repo's task of `kind` and `scope` on the row that nobody
 * asked them for: My repos, My tasks (taskChoiceOf), the item choice (All; Started: a person started or approved the item, or
 * `asker` asked for the task; Mine: this user did) and Manual only. A person's `do` that changes code goes by the Fix-up choice; their
 * question by none (owner, 12-01). Any task on a red-main PR also passes the Fix red main opt-in for the repo, whatever the rest
 * says (owner, 11-28); a `do` passes `redMain: false`, as that opt-in covers main-fix work only. A null row is automatic work not
 * yet taken up. Pure.
 */
function takesUnasked(st: UserSettings, login: string, o: { repo: string; kind: TaskKind; scope: TaskScope | null; row: RouteRow | null; redMain?: boolean; asker?: string | null }): boolean {
  if ((o.redMain ?? !!o.row?.redMain) && st.fixRedMain && fixRedMainCovers(st, [o.repo])) return true;
  if (st.manualOnly || (st.repos.length > 0 && !st.repos.includes(o.repo))) return false;
  const choice = o.kind === "do" ? (pushesOf(o.kind, o.scope) ? taskChoiceOf("fix", null) : null) : taskChoiceOf(o.kind, o.scope);
  if ((o.kind !== "do" && choice === null) || (choice !== null && skipsIn(st.skipTasks).has(choice))) return false;
  if (st.taskItems === "all") return true;
  const by = [o.row?.approved?.login, o.row?.started?.login, o.asker];
  return st.taskItems === "mine" ? by.some((l) => !!l && lower(l) === lower(login)) : by.some(person);
}

/** The logins with a runner of a maintainer or operator, sorted. */
const loginsOf = (s: RunnerSnapshot): string[] => [...new Set(s.runners.filter(takesCalls).map((r) => r.login))].sort();

/** Whether a user's runners take `asker`'s `do` of this form on the repo's item unasked (takesUnasked; the Fix red main opt-in does not count). */
const takesDo = (v: RouteView, login: string, o: { repo: string; pushes: boolean; row: RouteRow | null; asker: string }): boolean =>
  takesUnasked(settingsOf(v.snapshot, login), login, { repo: o.repo, kind: "do", scope: o.pushes ? "push" : "read-only", row: o.row, redMain: false, asker: o.asker });

/**
 * The login whose Interactive slots take `asker`'s question on the repo's item (`row`) now, the one with the most room: its user's
 * settings take the question (takesDo: not Manual only, repos and items fit); `busy` when every such user has all their Interactive
 * slots in use; null when none could. Never the asker. Pure.
 */
function interactiveRoute(v: RouteView, asker: string, repo: string, tiers: readonly Tier[], row: RouteRow | null): { login: string } | "busy" | null {
  let best: { login: string; room: number } | null = null, busy = false;
  for (const login of loginsOf(v.snapshot)) {
    if (lower(login) === lower(asker) || !takesDo(v, login, { repo, pushes: false, row, asker })) continue;
    const st = loginState(v, login, repo, tiers, "interactive");
    if (st.ok) { if (!best || st.room > best.room) best = { login, room: st.room }; }
    else if (full(st.why)) busy = true;
  }
  return best ? { login: best.login } : busy ? "busy" : null;
}

/** A question (a read-only `do`) may go to another user's Interactive slots: never a change, never on a quiet pull request. */
const asksElsewhere = (kind: TaskKind, scope: TaskScope | null, quiet: boolean): boolean => kind === "do" && !pushesOf(kind, scope) && !quiet;

// ---- what an item waits for (the facts) -------------------------------------------------------------------------------------

/**
 * The login among `logins` whose runners have the most room for a task needing `tiers` on the repo now, free slots before those a
 * person's task goes past (loginState `person`); null when none has room.
 */
function mostRoom(v: RouteView, logins: readonly string[], repo: string, tiers: readonly Tier[], person = false): string | null {
  let best: { login: string; room: number; idle: number } | null = null;
  for (const login of logins) {
    const st = loginState(v, login, repo, tiers, "slots", person);
    if (st.ok && (!best || st.idle > best.idle || (st.idle === best.idle && st.room > best.room))) best = { login, room: st.room, idle: st.idle };
  }
  return best?.login ?? null;
}

/** The logins whose runners take `asker`'s pushing `do` on the repo unasked (takesDo: not Manual only, Fix-up work, repos and items fit). */
const doPool = (v: RouteView, asker: string, repo: string, row: RouteRow | null): string[] =>
  loginsOf(v.snapshot).filter((l) => takesDo(v, l, { repo, pushes: true, row, asker }));

/**
 * Whether a task of `kind` a person asked for can run now on the runners it goes to, and why not. Their `do` goes to a shared
 * runner first: a change to one whose settings take it with a free slot (doPool), a question to another user's free Interactive slot
 * (asksElsewhere: never for a quiet pull request); then to their own runner, in its own lane. `shared`: their own runner
 * cannot take it and the shared ones are all busy. Any other kind: their own runner with room (the item's route covers the
 * shared runners). `quiet`: the item is a quiet pull request; `row`: the item's, for the shared runners' item choice.
 */
export function ownRunner(v: RouteView, login: string, repo: string, kind: TaskKind, scope: TaskScope | null = null, o: { quiet?: boolean; row?: RouteRow | null } = {}): RunnerFacts {
  const tiers = tiersFor(kind, scope);
  const st = loginState(v, login, repo, tiers, "slots", true);
  if (kind !== "do") return slotsOf(v, login, repo, tiers, true);
  let busy = false;
  if (pushesOf(kind, scope)) {
    const pool = doPool(v, login, repo, o.row ?? null);
    if (mostRoom(v, pool, repo, tiers, true)) return { first: login, ready: true };
    busy = pool.some((l) => { const x = loginState(v, l, repo, tiers, "slots", true); return !x.ok && full(x.why); });
  } else if (asksElsewhere(kind, scope, o.quiet ?? false)) {
    const other = interactiveRoute(v, login, repo, tiers, o.row ?? null);
    if (other && other !== "busy") return { first: login, ready: true };
    busy = other === "busy";
  }
  if (st.ok || full(st.why)) return { first: login, ready: true };
  return { first: login, ready: false, why: busy ? "busy" : st.why, ...(busy && { shared: true as const }), ...(!busy && st.offlineSince && { offlineSince: st.offlineSince }) };
}

/**
 * Whether a message a person sends on the item can be read and answered now (Talk): another user's free Interactive slot first
 * (asksElsewhere), else their own runner. The reading of free text runs on the same runners (src/commands/read.ts). `changes`:
 * a change they ask for can run now (ownRunner). `ahead`: the interactive calls queued now; `row`: the item's, for the shared
 * runners' item choice. Pure.
 */
export function talkOf(v: RouteView, login: string, repo: string, o: { quiet: boolean; ahead: number; row?: RouteRow | null }): Talk {
  const row = o.row ?? null;
  const changes = ownRunner(v, login, repo, "do", "push", { row }).ready;
  const tiers = tiersFor("do", "read-only");
  const other = o.quiet ? null : interactiveRoute(v, login, repo, tiers, row);
  if (other && other !== "busy") return { state: "opted-in", changes };
  const st = loginState(v, login, repo, tiers, "slots", true);
  if (st.ok || full(st.why)) return { state: "own", changes };
  if (other === "busy") return { state: "busy", ahead: o.ahead, changes };
  return { state: "none", changes };
}

/** How long one person's talk state on the same items is reused: every change of the core reads an open item again. */
const TALK_KEEP_MS = 3_000;
const talkKept = new Map<string, { at: number; talk: Promise<Talk> }>();

/**
 * Whether a model can read what `login` writes on the items now (talkOf over the routing view and the queued interactive calls):
 * the item page shows it before they type, and request() checks it before it records a message for a later reading. The repo is
 * the first item's; any quiet item among them keeps the question off other users' Interactive slots.
 */
export function talkFor(db: Db, login: string, items: ItemKey | readonly ItemKey[]): Promise<Talk> {
  const list: readonly ItemKey[] = Array.isArray(items) ? items : [items as ItemKey];
  if (!list.length) return Promise.resolve({ state: "none", changes: false });
  const now = Date.now();
  const ids = list.map((i) => itemId(i));
  const key = `${lower(login)}\n${ids.join(",")}`;
  const hit = talkKept.get(key);
  if (hit && now - hit.at < TALK_KEEP_MS) return hit.talk;
  for (const [k, v] of talkKept) if (now - v.at >= TALK_KEEP_MS) talkKept.delete(k);
  // Kept for every job of the process: read as no job's (src/runner/job-scope.ts).
  const talk = outsideJob(async () => {
    const [v, ahead, quiet, row] = await Promise.all([loadRouteView(db, now), countQueuedInteractive(db), loadQuiet(db, ids), loadItemRow(db, list[0]!)]);
    return talkOf(v, login, list[0]!.repo, { quiet: quiet.size > 0, ahead, row });
  });
  talkKept.set(key, { at: now, talk });
  void talk.catch(() => talkKept.delete(key));
  return talk;
}

/**
 * Whether the automatic merge rule takes up a PR with this review route (design 2.4, 10.4): an opted-in runner can review it
 * now, or every opted-in runner that could is busy, so the review waits for a slot. Offline, not ready or without the model,
 * the PR stays idle. The reducer's `auto-eligible` and the cut-over's rule check both go by it.
 */
export function ruleTakesUp(r: RunnerFacts | undefined): boolean {
  return r?.ready === true || (r?.first === null && full(r.why));
}

/**
 * The route of one model kind of an item: the shared runners first (those whose users opted in for the repo, the task kind and the
 * item), then the approver's or starter's runner when none of them has room. Ready while one of them can take the task now. When
 * no shared runner can, the person's runner's facts, with `shared` when some shared runner is full (the task goes to whichever
 * frees first) and `sharedAtLimit` when each such runner is held by its own Max calls at once rather than by its slots; without
 * a person, full opted-in runners read `busy`, or `at-limit` when only Max calls at once holds them. `redMain`: the item is a red-main PR (the
 * row's mark when absent). `routeAs`: the kind whose opt-in routes a task next() starts of this kind (TaskTrigger.routeAs).
 * `asker`: the person who asked for the task, whose work goes past background calls and counts for the item choice. A null row is
 * automatic work not yet taken up.
 */
export function runnerRoute(v: RouteView, o: { row: RouteRow | null; repo: string; kind: TaskKind; scope?: TaskScope | null; redMain?: boolean; routeAs?: TaskKind; asker?: string | null }): RunnerFacts {
  const scope = o.scope ?? null, tiers = tiersFor(o.kind, scope);
  const first = o.row ? firstLogin(o.row) : null;
  const asker = person(o.asker) ? o.asker : null;
  const as = o.routeAs ? { kind: o.routeAs, scope: null } : { kind: o.kind, scope };
  const takers = loginsOf(v.snapshot).filter((l) => takesUnasked(settingsOf(v.snapshot, l), l, { repo: o.repo, ...as, row: o.row, redMain: o.redMain, asker }));
  // A person's work (their item, or a task they asked for) goes past background calls (loginState `person`), as routeTasks binds it.
  const states = takers.map((l) => loginState(v, l, o.repo, tiers, "slots", first !== null || asker !== null));
  if (states.some((x) => x.ok)) return { first: null, ready: true };
  const fulls = states.flatMap((x) => (!x.ok && full(x.why) ? [x.why] : []));
  const atLimit = fulls.length > 0 && fulls.every((w) => w === "at-limit");
  const own = first ? slotsOf(v, first, o.repo, tiers, true) : null;
  if (own) return fulls.length ? { ...own, shared: true, ...(atLimit && { sharedAtLimit: true as const }) } : own;
  if (fulls.length) return { first: null, ready: false, why: atLimit ? "at-limit" : "busy" };
  const manual = loginsOf(v.snapshot).some((l) => settingsOf(v.snapshot, l).manualOnly && loginState(v, l, o.repo, tiers).ok);
  return { first: null, ready: false, why: manual ? "manual-only" : "not-opted-in" };
}

/** Whether one login's runners have room for a task needing `tiers` now (a person's task: `person`), as RunnerFacts naming them. */
function slotsOf(v: RouteView, login: string, repo: string, tiers: readonly Tier[], person = false): RunnerFacts {
  const st = loginState(v, login, repo, tiers, "slots", person);
  return st.ok ? { first: login, ready: true } : { first: login, ready: false, why: st.why, ...(st.offlineSince && { offlineSince: st.offlineSince }) };
}

// ---- which runner claims a run ------------------------------------------------------------------------------------------------

/** `interactive`: another person's question, on the login's Interactive slots. */
export type Route = { login: string; ownLane: boolean; interactive?: true };

/** Counts a claim on `login`, so one pass does not over-fill its runners. */
const take = (v: RouteView, login: string, ownLane: boolean): Route => {
  if (!ownLane) v.pending.set(lower(login), (v.pending.get(lower(login)) ?? 0) + 1);
  return { login, ownLane };
};
const takeInteractive = (v: RouteView, login: string): Route => {
  v.interactivePending.set(lower(login), (v.interactivePending.get(lower(login)) ?? 0) + 1);
  return { login, ownLane: false, interactive: true };
};

/**
 * The person whose runner a task falls back to when no shared runner has room: who asked for it, else the approver or starter,
 A person's own `do` is not here: it goes by doRoute.
 */
function ownRoute(v: RouteView, task: Task, row: RouteRow, tiers: readonly Tier[] = tiersFor(task.kind, task.scope)): Route | null {
  const repo = task.item.repo;
  const asked = person(task.requestedBy?.login) ? task.requestedBy!.login : null;
  for (const login of [asked, firstLogin(row)]) if (login && loginState(v, login, repo, tiers, "slots", true).ok) return take(v, login, false);
  return null;
}

/**
 * A person's own `do`, shared runners first: a change to the runner with the most room among those whose settings take it
 * (doPool), in one of its slots (runLane); a question to another user's free Interactive slot (asksElsewhere). Then their own
 * runner, in its own lane (no room). Null for a task that is no person's `do`, and `none` when none can take it now. Counts the
 * claim in `v`.
 */
function doRoute(v: RouteView, task: Task, row: RouteRow, quiet: boolean): Route | "none" | null {
  const asked = person(task.requestedBy?.login) ? task.requestedBy!.login : null;
  if (!asked || task.kind !== "do") return null;
  const repo = task.item.repo, tiers = tiersFor(task.kind, task.scope);
  if (pushesOf(task.kind, task.scope)) {
    const shared = mostRoom(v, doPool(v, asked, repo, row), repo, tiers, true);
    if (shared) return take(v, shared, lower(shared) === lower(asked));
  } else if (asksElsewhere(task.kind, task.scope, quiet)) {
    const other = interactiveRoute(v, asked, repo, tiers, row);
    if (other && other !== "busy") return takeInteractive(v, other.login);
  }
  const st = loginState(v, asked, repo, tiers, "slots", true);
  return st.ok || full(st.why) ? take(v, asked, true) : "none";
}

/**
 * Where a run of `task` claimed by `login` runs: a person's `do` on their own runner in its own lane, outside its limit; their
 * question on another user's runner on that user's Interactive slots; their change on a shared runner, and any other task, in one
 * of the runner's slots, counting toward that runner's own Max calls at once. The routes above bind it so (doRoute).
 */
export function runLane(task: Pick<Task, "kind" | "pushes"> & { requestedBy: { login: string } | null }, login: string): "own" | "interactive" | "slots" {
  if (task.kind !== "do") return "slots";
  const asker = person(task.requestedBy?.login) ? task.requestedBy!.login : null;
  if (asker && lower(asker) === lower(login)) return "own";
  return task.pushes ? "slots" : "interactive";
}

/** Whether a task is a person's work: someone asked for it, or a person started or approved its item. */
const personsTask = (task: Task, row: RouteRow): boolean => person(task.requestedBy?.login) || firstLogin(row) !== null;

/**
 * The kind whose opt-in routes a task next() started (TaskTrigger.routeAs). An automatic autorepin a release before routeAs queued
 * has none and routes as a fix-up; drop that fallback after the next deploy after 2026-12-07.
 */
function routeAsOf(task: Task): Exclude<TaskKind, "do"> | undefined {
  if (task.requestedBy !== null) return undefined;
  return task.trigger.routeAs ?? (task.kind === "do" && task.trigger.preset === "autorepin" ? "fix" : undefined);
}

/**
 * An opted-in runner for the task: the login with the most room first, so the work spreads; a person's task (personsTask) goes
 * past background calls (loginState `person`). A person's `do` goes by doRoute; a task next() started with a `routeAs` kind (the
 * automatic autorepin) goes to runners opted in to that kind. Counts the claim in `v`.
 */
function optedInRoute(v: RouteView, task: Task, row: RouteRow, tiers: readonly Tier[] = tiersFor(task.kind, task.scope)): Route | null {
  const routeAs = routeAsOf(task);
  if (task.kind === "do" && !routeAs) return null;
  const repo = task.item.repo;
  const as = routeAs ? { kind: routeAs, scope: null } : { kind: task.kind, scope: task.scope };
  const asker = person(task.requestedBy?.login) ? task.requestedBy!.login : null;
  const best = mostRoom(v, loginsOf(v.snapshot).filter((l) => takesUnasked(settingsOf(v.snapshot, l), l, { repo, ...as, row, asker })), repo, tiers, personsTask(task, row));
  return best ? take(v, best, false) : null;
}

/**
 * The claim class of a task: 0 the merge path of people's work (onMergePath: what carries a PR approved for merge into the
 * default branch), 1 the merge path of the automatic merge rule's, 2 the rest of people's work (personsTask), 3 the rest of the
 * automatic work. Lower classes are claimed first.
 */
export const claimClass = (task: Task, row: RouteRow): number => (onMergePath(task, row) ? 0 : 2) + (personsTask(task, row) ? 0 : 1);

/**
 * Queued tasks in claim order: the merge path first (the conflict resolutions, CI fixes, fix-ups and checks that get approved PRs
 * merged, so the PR backlog clears before new work takes the runners), people's work before automatic work in each (claimClass),
 * and in each class the order given (heaviest item first, then the oldest task: queuedCands). Stable.
 */
export function claimOrder<C extends RouteCand>(tasks: readonly C[]): C[] {
  const cls = new Map(tasks.map((c) => [c, claimClass(c.task, c.row)]));
  return [...tasks].sort((a, b) => cls.get(a)! - cls.get(b)!);
}

/**
 * Binds queued tasks to logins in claim order (claimOrder). A person's `do` goes by doRoute. Every other task a person asked
 * for, started or approved goes first to a shared runner with room (optedInRoute), else to the runner of who asked for it, else
 * the approver's or starter's, when it has room (owner, 12-01: the subscriptions set up for AutoCraft take approved work first,
 * and a busy pool never delays it). Automatic work goes only to opted-in runners. A task left out keeps its runner wait and is
 * bound to whichever frees first. Pure; counts the claims in `v`.
 */
export function routeTasks(v: RouteView, tasks: readonly RouteCand[]): Map<number, Route> {
  const out = new Map<number, Route>();
  for (const { task, row, quiet } of claimOrder(tasks)) {
    const own = doRoute(v, task, row, quiet ?? false);
    if (own === "none") continue;
    const r = own ?? (personsTask(task, row) ? optedInRoute(v, task, row) ?? ownRoute(v, task, row) : optedInRoute(v, task, row));
    if (r) out.set(task.id, r);
  }
  return out;
}

/** A queued task with its item's row, as routeTasks reads it. */
export type RouteCand = { task: Task; row: RouteRow; /** A quiet pull request's. */ quiet?: boolean };

/**
 * The queued model tasks a routing pass considers, heaviest item first, then the oldest task (the order inside each claim class,
 * claimOrder): none in its backoff,
 * none a switch pauses (automatic work nobody asked for while the pipeline or the repo is off: src/item/facts.ts pausesOf), and a
 * pushing task only on an item that works or waits for a runner. Each question on a pull request carries whether it is quiet
 * (asksElsewhere).
 */
export async function queuedCands(db: Db, now: string): Promise<RouteCand[]> {
  const queued = (await queuedRouteCands(db)).filter(({ task }) => !HARNESS_KINDS.includes(task.kind) && !(task.notBefore !== null && task.notBefore > now));
  if (!queued.length) return [];
  const [tracked, cfg] = await db.together(() => Promise.all([loadTrackedRepos(db), readConfig(db, ["pipeline_enabled"])]));
  const switchedOff = (task: Task, row: RouteRow): boolean =>
    automatic(row) && !(task.requestedBy && task.requestedBy.login !== AUTO_RULE) && (!cfg.pipelineEnabled || !(tracked.get(task.item.repo)?.on ?? false));
  const cands = queued.filter(({ task, row }) => !switchedOff(task, row) && (!task.pushes || row.state === "working" || (row.state === "waiting" && row.wait?.kind === "runner")));
  cands.sort((a, b) => b.row.weight - a.row.weight || a.task.id - b.task.id);
  const asks = [...new Set(cands.flatMap(({ task, row }) => (task.kind === "do" && !task.pushes && row.kind === "pr" ? [itemId(task.item)] : [])))];
  const quiet = asks.length ? await loadQuiet(db, asks) : new Set<string>();
  return cands.map((c) => ({ ...c, quiet: quiet.has(itemId(c.task.item)) }));
}

/**
 * The routing view as an item's facts read it: one routing pass over the queued tasks whose item works or waits for a runner as
 * last reduced, in claim order (`order`: claimOrder, as routeTasks binds; `rank` is the entry's claimClass), with the runner each
 * was bound to. An item reads the runners' room after the claims of the tasks ahead of it only, so a task the
 * pass binds reads room on its runner, and one it leaves out reads the hold that left it out (every slot in use, or Max calls at
 * once reached), which its line names.
 */
export type AheadView = { view: RouteView; order: readonly { item: string; rank: number; weight: number; route: Route | null }[] };

/** The AheadView of a routing pass's tasks (`cands`, in claim order) and the routes it bound. Pure. */
function aheadFrom(v: RouteView, cands: readonly RouteCand[], routes: ReadonlyMap<number, Route>): AheadView {
  const order = claimOrder(cands).map(({ task, row }) => ({ item: itemId(task.item), rank: claimClass(task, row), weight: row.weight, route: routes.get(task.id) ?? null }));
  return { view: { ...v, pending: new Map(v.pending), interactivePending: new Map(v.interactivePending) }, order };
}

/** One routing pass over the queued tasks (queuedCands) whose item works or waits for a runner as last reduced. Pure. */
export function aheadOf(v: RouteView, cands: readonly RouteCand[]): AheadView {
  const waiting = cands.filter(({ row }) => row.state === "working" || (row.state === "waiting" && row.wait?.kind === "runner"));
  return aheadFrom(v, waiting, routeTasks({ ...v, pending: new Map(v.pending), interactivePending: new Map(v.interactivePending) }, waiting));
}

/** How long a process's facts reuse the last routing pass (cachedAhead) instead of routing again. */
export const AHEAD_KEEP_MS = 3_000;
const aheadKept = new WeakMap<Db, { at: number; ahead: AheadView }>();

/** Keeps a routing pass's AheadView for the facts this process loads within AHEAD_KEEP_MS. */
export function keepAhead(db: Db, at: number, ahead: AheadView): void {
  aheadKept.set(db, { at, ahead });
}

/** The AheadView kept within AHEAD_KEEP_MS before `now`, if any. */
export function cachedAhead(db: Db, now: number): AheadView | null {
  const k = aheadKept.get(db);
  return k && now >= k.at && now - k.at < AHEAD_KEEP_MS ? k.ahead : null;
}

/**
 * The AheadView an item's facts read: the one kept from this process's last routing pass, else the runners' room with no queue
 * ahead (loadRouteView). Facts load inside the reducer's writes, so they never run a pass themselves; primeAhead runs one outside.
 */
export async function aheadFor(db: Db, nowMs: number): Promise<AheadView> {
  return cachedAhead(db, nowMs) ?? { view: await loadRouteView(db, nowMs), order: [] };
}

/** Runs and keeps one pass over the queued tasks (aheadOf) unless one is kept; called outside any transaction. */
export async function primeAhead(db: Db, nowMs: number): Promise<void> {
  if (cachedAhead(db, nowMs)) return;
  const [v, cands] = await Promise.all([loadRouteView(db, nowMs), queuedCands(db, new Date(nowMs).toISOString())]);
  keepAhead(db, nowMs, aheadOf(v, cands));
}

/**
 * The view one item's facts read (AheadView): the claims of the tasks ahead of the item's first queued task; for an item with no
 * task in the pass, of every task that would bind before work of its row: a lower claim class (the row's is the merge path's for a
 * PR approved for merge, whose next tasks are on it), then heavier or as heavy. Pure.
 */
export function viewFor(a: AheadView, item: string, row: Pick<ItemRow, "kind" | "goal" | "approved" | "started" | "weight"> & { requests?: ItemRow["requests"] }): RouteView {
  const v: RouteView = { ...a.view, pending: new Map(a.view.pending), interactivePending: new Map(a.view.interactivePending) };
  let at = a.order.findIndex((e) => e.item === item);
  if (at < 0) {
    const mine = firstLogin(row) !== null || (row.requests ?? []).some((r) => person(r.requestedBy?.login));
    const rank = (mergeApproved(row) ? 0 : 2) + (mine ? 0 : 1);
    at = a.order.filter((e) => e.rank < rank || (e.rank === rank && e.weight >= row.weight)).length;
  }
  for (const { route } of a.order.slice(0, at)) {
    if (!route) continue;
    const key = lower(route.login);
    if (route.interactive) v.interactivePending.set(key, (v.interactivePending.get(key) ?? 0) + 1);
    else if (!route.ownLane) v.pending.set(key, (v.pending.get(key) ?? 0) + 1);
  }
  return v;
}

/**
 * One routing pass that binds only tasks a runner can claim now: routeTasks over the queued tasks in the order given, where a task
 * whose hold is not the runner wait (a pause, an infra wait, a pod or an upstream: src/item/next.ts queuedHold) takes no room, so
 * the tasks behind it get the room it would have held (the claim would refuse it). `runnable` answers for a batch of tasks which of
 * them wait for a runner; it is asked in claim order (claimOrder) about the tasks the pass would bind
 * whose answer is not known, and as many next in line, so a batch stays a small multiple of the runners' free room, until every
 * bound task is known to wait for a runner. Counts the claims in `v`; `keep` gets the pass's AheadView, for the facts.
 */
export async function routeRunnable<C extends RouteCand>(v: RouteView, tasks: readonly C[], runnable: (batch: readonly C[]) => Promise<ReadonlySet<number>>, keep?: (ahead: AheadView) => void): Promise<Map<number, Route>> {
  const order = claimOrder(tasks);
  const known = new Map<number, boolean>();
  for (;;) {
    const pass: RouteView = { ...v, pending: new Map(v.pending), interactivePending: new Map(v.interactivePending) };
    const routes = routeTasks(pass, order.filter(({ task }) => known.get(task.id) !== false));
    const unknown = order.filter(({ task }) => routes.has(task.id) && !known.has(task.id));
    if (!unknown.length) {
      keep?.(aheadFrom(v, order.filter(({ task }) => known.get(task.id) !== false), routes));
      for (const [k, n] of pass.pending) v.pending.set(k, n);
      for (const [k, n] of pass.interactivePending) v.interactivePending.set(k, n);
      return routes;
    }
    const ask = new Set(unknown);
    for (const c of order) {
      if (ask.size >= 2 * unknown.length) break;
      if (!known.has(c.task.id)) ask.add(c);
    }
    const batch = [...ask];
    const yes = await runnable(batch);
    for (const { task } of batch) known.set(task.id, yes.has(task.id));
  }
}

// ---- a review's specialist passes -------------------------------------------------------------------------------------------

/** Where a specialist pass runs: the login, and the tier its model is of. */
export type PassPlace = { login: string; tier: Tier };

/** The tiers from the smallest up. */
const TIERS_UP: readonly Tier[] = ["small", "mid", "top"];

/**
 * The router of one review's specialist passes over one view, so every pass it places counts against the room of the next
 * (take) and the passes spread over the runners with room. A pass goes by the review task's own rules (routeTasks) with the
 * pass's tier: a shared runner whose user opted in for the repo, the task and the item, the one with the most room first; then
 * the runner of who asked for the review, the approver's or the starter's. When none
 * has room now the pass queues for `own`, the review's own runner, on the lowest tier at or above the pass's that its runners
 * offer (the pass's own when they offer none), so it is not given back for a model that runner lacks. Null with no `own` then.
 * `row` null (an item with no row) routes every pass to `own`.
 */
export function passRouter(v: RouteView, task: Task, row: ItemRow | null, own: string | null): (tier: Tier) => PassPlace | null {
  const ownTiers = new Set(own ? v.snapshot.runners.filter((r) => lower(r.login) === lower(own) && takesCalls(r) && r.harness === "claude").flatMap((r) => [...tiersOf(r.models, v.accepted)]) : []);
  return (tier) => {
    if (row) {
      const r = optedInRoute(v, task, row, [tier]) ?? (personsTask(task, row) ? ownRoute(v, task, row, [tier]) : null);
      if (r) return { login: r.login, tier };
    }
    if (!own) return null;
    take(v, own, false);
    return { login: own, tier: TIERS_UP.slice(TIERS_UP.indexOf(tier)).find((t) => ownTiers.has(t)) ?? tier };
  };
}

/**
 * passRouter with the view and the item's row read now. `placed`: the review's passes already queued or running,
 * by login, which the view does not count (a sibling call is no run), counted as taken.
 */
export async function loadPassRouter(db: Db, task: Task, own: string | null, placed: ReadonlyMap<string, number> = new Map()): Promise<(tier: Tier) => PassPlace | null> {
  const row = await loadItemRow(db, task.item);
  const v = await loadRouteView(db, Date.now());
  for (const [login, n] of placed) v.pending.set(lower(login), (v.pending.get(lower(login)) ?? 0) + n);
  return passRouter(v, task, row, own);
}

// ---- a bound call whose runner went away ---------------------------------------------------------------------------------------

/** How long a bound runner must stay unable to take its queued call before the call is given back. */
export const GIVE_BACK_AFTER_MS = 2 * 60_000;
const GIVE_BACK_CHECK_MS = 15_000;

/**
 * For a turn queued for `login`'s runners: a check that returns why the call goes back (none of the login's runners can take
 * it: offline, not ready, quota-held, its harness login refreshing, not claiming, or without the turn's model) once that has
 * held for GIVE_BACK_AFTER_MS, else null. Busy runners keep the call on every lane: a slot frees (the own lane is never full). On
 * the interactive lane a runner that no longer runs one, or a user who set their Interactive slots to 0, gives it back. Given back, the run ends as infra on the
 * runner layer, and the task is bound again at once to whichever runner can take it then (src/task/retry.ts). `gaveBack`, called
 * once the call is withdrawn, counts the give-back as a drop of the credentials at fault (loginState `fault`: offline, not ready,
 * quota-held, not claiming; not a missing model or a login refresh) toward their cool-off (noteDrops), so a runner that keeps
 * giving calls back stops being bound new ones.
 */
export function giveBackCheck(db: Db, login: string, repo: string, tier: Tier, lane: ReturnType<typeof runLane> = "slots"): GiveBack {
  let since: number | null = null, checked = -Infinity, why: RunnerWhy | null = null, fault: CoolRunner[] = [];
  return Object.assign(async (nowMs: number) => {
    if (nowMs - checked >= GIVE_BACK_CHECK_MS) {
      checked = nowMs;
      const [snapshot, accepted] = await db.together(() => Promise.all([loadRunnerSnapshot(db, nowMs), acceptedModels(db)]));
      const st = loginState({ snapshot, accepted, pending: new Map(), interactivePending: new Map(), now: nowMs }, login, repo, [tier], lane === "interactive" ? "interactive" : "slots");
      why = st.ok || full(st.why) ? null : st.why;
      fault = !st.ok && st.fault ? st.fault : [];
      if (why === null) since = null;
      else since ??= nowMs;
    }
    return why !== null && since !== null && nowMs - since >= GIVE_BACK_AFTER_MS ? `${login}'s Task Runner can no longer take it (${why})` : null;
  }, {
    unable: () => why !== null || checked === -Infinity,
    gaveBack: async (callId: number, nowMs: number) => {
      const words = why ? WHY_WORDS[why] : undefined;
      if (words && fault.length) await noteDrops(db, fault.map((r) => ({ ...r, callId, gaveBack: words })), nowMs);
    },
  });
}

/** The give-back reasons that count toward a cool-off, as its reason names them. */
const WHY_WORDS: Partial<Record<RunnerWhy, string>> = { offline: "offline", "not-ready": "not ready", "quota-held": "holding for its reserve" };

/**
 * giveBackCheck's check; `unable`: the bound runner could not take the call at the last look (or none was made yet), so the wait
 * may end in a give-back; `gaveBack`: records the give-back of the withdrawn call.
 */
export type GiveBack = ((nowMs: number) => Promise<string | null>) & { unable: () => boolean; gaveBack: (callId: number, nowMs: number) => Promise<void> };
