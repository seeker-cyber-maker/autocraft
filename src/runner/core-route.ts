// Task Runner routing for core tasks (design 3.1, "Where the model runs"), in one place: `runnerRoute` says what a queued
// task of an item waits for (the facts), `routeTasks` binds queued tasks to logins in claim order (the claim), and
// `giveBackCheck` says when a bound call's runner can no longer take it. A person's own `do` task goes to their own runner,
// outside its calls-at-once limit; their question (a read-only `do`) that their own runner cannot take goes to the Interactive
// slots of another user who keeps some (the same opt-in as the model reading and Discord calls), never for a quiet pull request,
// and a change only to their own; any other task a person asked for to their runner first; then to the approver's or
// starter's runner, then to a runner whose user opted in for the repo, the task kind and the item, never one that did not opt
// in. A task next() starts with a `routeAs` kind (the automatic autorepin, a `do`) counts as that kind for the opt-in. A login takes a task only through a runner of a maintainer or operator that reports ready, is claiming (a live lease or
// a recent empty claim), offers the models the task needs and whose harness login is not about to refresh; and only while
// its free slots, less every lease it holds and the tasks bound to it that have no lease yet, leave room.
import type { Db } from "../db/index.ts";
import { AUTO_RULE, itemId, personOf, type ItemKey, type ItemRow, type RunnerFacts, type RunnerWhy, type Talk } from "../item/contract.ts";
import { pushesOf, type Task, type TaskKind, type TaskScope } from "../task/contract.ts";
import { taskPromptId } from "../task/kinds/prompt-text.ts";
import { loadPermissionDenials } from "../data/access/index.ts";
import { countQueuedInteractive, loadRunnerSnapshot, STATUS_FRESH_MS, type UserSettings } from "../data/runners/index.ts";
import { loadQuiet } from "../data/security/index.ts";
import type { RunnerRow, RunnerSnapshot } from "../data/runners/types.ts";
import { liveRunLanes } from "../data/task/index.ts";
import { ensurePrompts } from "../data/prompts/index.ts";
import { claudePromptOf } from "../prompts/index.ts";
import { acceptedModels, tierOfModel } from "../remote/mode.ts";
import type { Tier } from "../remote/protocol.ts";
import { callsLeftOf, canWriteOf, freeSlotsOf, freshReady, isActive, settingsOf, takesCalls, tiersOf } from "../remote/view.ts";
import { fixRedMainCovers } from "../remote/fix-red-main.ts";
import { skipsIn, taskChoiceOf } from "../remote/my-tasks.ts";

const lower = (s: string) => s.toLowerCase();
const person = (login: string | undefined | null): login is string => !!login && login !== AUTO_RULE;

/** The person whose runner a task of the row goes to first: the approver, else the starter; never the automatic rule. */
const firstLogin = (row: ItemRow): string | null => personOf(row);

/**
 * What the routing reads: the runners, the accepted model families, and the core tasks each login holds that have no lease yet,
 * in its slots (`pending`) and on its Interactive slots (`interactivePending`: other people's questions).
 */
export type RouteView = { snapshot: RunnerSnapshot; accepted: Record<Tier, string[]>; pending: Map<string, number>; interactivePending: Map<string, number>; now: number };

/**
 * The runners, the accepted models and the tasks bound to each login: a login's live runs, less the calls bound to it that
 * a runner leased (those count among its leases), are runs that will take a slot (a run claimed before its workspace is
 * ready, or a turn queued for its runner). A person's own `do` run counts too, although it runs outside their limit.
 */
export async function loadRouteView(db: Db, nowMs: number): Promise<RouteView> {
  const [snapshot, accepted, runs] = await db.together(() => Promise.all([
    loadRunnerSnapshot(db, nowMs, { started: async () => ({ live: [], prs: [] }), denials: loadPermissionDenials }),
    acceptedModels(db),
    liveRunLanes(db),
    ensurePrompts(db),
  ]));
  const pending = new Map<string, number>(), interactivePending = new Map<string, number>();
  for (const r of runs) {
    const m = r.interactive ? interactivePending : pending;
    m.set(lower(r.login), (m.get(lower(r.login)) ?? 0) + 1);
  }
  for (const [login, n] of pending) pending.set(login, Math.max(0, n - (snapshot.leasedByLogin.get(login)?.bound ?? 0)));
  // Only question calls stand for question runs: a Discord call or a command reading leased on the same slots is no run's.
  for (const [login, n] of interactivePending) interactivePending.set(login, Math.max(0, n - (snapshot.leasedByLogin.get(login)?.asks ?? 0)));
  return { snapshot, accepted, pending, interactivePending, now: nowMs };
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

type LoginState = { ok: true; room: number } | { ok: false; why: RunnerWhy; offlineSince?: string };

/** Where a login's runners take the task: their slots (or own lane), or their user's Interactive slots. */
type Lane = "slots" | "interactive";

/**
 * Whether the login's runners can take a task needing `tiers` (the first is its turn's) on `repo` now, and the room they have
 * for it; else the first reason in the order a person fixes them: offline, not ready (cooling off, quota-held, its harness
 * login about to refresh, or reporting but not claiming), no model of a needed tier, or every slot taken. On the `interactive`
 * lane the room is the user's Interactive slots, less their interactive leases and the questions bound to them without one. Pure.
 */
function loginState(v: RouteView, login: string, repo: string, tiers: readonly Tier[], lane: Lane = "slots"): LoginState {
  const s = v.snapshot, key = lower(login), now = v.now;
  const mine = s.runners.filter((r) => lower(r.login) === key && takesCalls(r));
  const fresh = mine.filter((r) => r.reportedAt !== null && r.reportedAt >= now - STATUS_FRESH_MS);
  if (!fresh.length) {
    const seen = mine.flatMap((r) => (r.reportedAt ? [r.reportedAt] : []));
    return { ok: false, why: "offline", ...(seen.length && { offlineSince: new Date(Math.max(...seen)).toISOString() }) };
  }
  if (!canWriteOf(s)(login, repo)) return { ok: false, why: "not-ready" };
  const ready = fresh.filter((r) => freshReady(s, r, now));
  if (!ready.length) {
    const why = s.cooled.has(key) ? "not-ready" : fresh.some((r) => r.readiness === "quota-held") ? "quota-held" : fresh.some((r) => r.readiness === "login-refresh") ? "login-refresh" : "not-ready";
    return { ok: false, why };
  }
  // A harness login that renews soon leaves every core turn (an hour's limit) for after its refresh (src/remote/calls.ts LOGIN_CUT_MIN_MS).
  const roomy = ready.filter((r) => (r.loginRenewsAt ?? 0) <= now);
  if (!roomy.length) return { ok: false, why: "login-refresh" };
  const active = roomy.filter((r) => isActive(r, now));
  if (!active.length) return { ok: false, why: "not-ready" };
  const offers = (r: RunnerRow, t: Tier) => tiersOf(r.models, v.accepted).has(t);
  const turn = tiers[0];
  const takers = turn ? active.filter((r) => offers(r, turn)) : active;
  if (!takers.length || tiers.some((t) => !active.some((r) => offers(r, t)))) return { ok: false, why: "no-model" };
  if (lane === "interactive") {
    // Other people's questions only on slots the user set: an operator's default slot serves Discord calls alone.
    const slots = settingsOf(s, login).interactiveSlots ?? 0;
    if (slots <= 0) return { ok: false, why: "not-opted-in" };
    const used = (s.leasedByLogin.get(key)?.interactive ?? 0) + (v.interactivePending.get(key) ?? 0);
    return slots - used > 0 ? { ok: true, room: slots - used } : { ok: false, why: "busy" };
  }
  const free = takers.reduce((n, r) => n + freeSlotsOf(r), 0);
  const room = Math.min(free, callsLeftOf(s, login)) - (v.pending.get(key) ?? 0);
  return room > 0 ? { ok: true, room } : { ok: false, why: "busy" };
}

/**
 * Whether a user's Task Runner settings let their runners take the repo's task of `kind` and `scope` on the row that nobody
 * asked them for: My repos, My tasks (taskChoiceOf), the item choice (All; Started: a person started or approved the item;
 * Mine: this user did) and Manual only. Any task on a red-main PR also passes the Fix red main opt-in for the repo, whatever
 * the rest says (owner, 11-28). A null row is automatic work not yet taken up. Pure.
 */
function takesUnasked(st: UserSettings, login: string, o: { repo: string; kind: TaskKind; scope: TaskScope | null; row: ItemRow | null; redMain?: boolean }): boolean {
  if ((o.redMain ?? !!o.row?.redMain) && st.fixRedMain && fixRedMainCovers(st, [o.repo])) return true;
  if (st.manualOnly || (st.repos.length > 0 && !st.repos.includes(o.repo))) return false;
  const choice = taskChoiceOf(o.kind, o.scope);
  if (choice === null || skipsIn(st.skipTasks).has(choice)) return false;
  if (st.taskItems === "all") return true;
  const by = [o.row?.approved?.login, o.row?.started?.login];
  return st.taskItems === "mine" ? by.some((l) => !!l && lower(l) === lower(login)) : by.some(person);
}

/** The logins with a runner of a maintainer or operator, sorted. */
const loginsOf = (s: RunnerSnapshot): string[] => [...new Set(s.runners.filter(takesCalls).map((r) => r.login))].sort();

/**
 * The login whose Interactive slots take `asker`'s question on the repo now, the one with the most room; `busy` when every user
 * who keeps Interactive slots and could take it has them all in use; null when none could. Never the asker. Pure.
 */
function interactiveRoute(v: RouteView, asker: string, repo: string, tiers: readonly Tier[]): { login: string } | "busy" | null {
  let best: { login: string; room: number } | null = null, busy = false;
  for (const login of loginsOf(v.snapshot)) {
    if (lower(login) === lower(asker)) continue;
    const st = loginState(v, login, repo, tiers, "interactive");
    if (st.ok) { if (!best || st.room > best.room) best = { login, room: st.room }; }
    else if (st.why === "busy") busy = true;
  }
  return best ? { login: best.login } : busy ? "busy" : null;
}

/** A question (a read-only `do`) may go to another user's Interactive slots: never a change, never on a quiet pull request. */
const asksElsewhere = (kind: TaskKind, scope: TaskScope | null, quiet: boolean): boolean => kind === "do" && !pushesOf(kind, scope) && !quiet;

// ---- what an item waits for (the facts) -------------------------------------------------------------------------------------

/**
 * Whether one person's own runner can take a task of `kind` on the repo now, and why not; their own `do` takes no room. Their
 * question their own runner cannot take is ready while another user's Interactive slots can take it, `busy` while those are
 * all in use (asksElsewhere). `quiet`: the item is a quiet pull request.
 */
export function ownRunner(v: RouteView, login: string, repo: string, kind: TaskKind, scope: TaskScope | null = null, o: { quiet?: boolean } = {}): RunnerFacts {
  const tiers = tiersFor(kind, scope);
  const st = loginState(v, login, repo, tiers);
  if (st.ok || (kind === "do" && st.why === "busy")) return { first: login, ready: true };
  if (asksElsewhere(kind, scope, o.quiet ?? false)) {
    const other = interactiveRoute(v, login, repo, tiers);
    if (other === "busy") return { first: login, ready: false, why: "busy" };
    if (other) return { first: login, ready: true };
  }
  return { first: login, ready: false, why: st.why, ...(st.offlineSince && { offlineSince: st.offlineSince }) };
}

/**
 * Whether a message a person sends on the item can be read and answered now (Talk): their own runner when it takes their
 * question, else another user's Interactive slots (asksElsewhere). The reading of free text runs on the same runners
 * (src/commands/read.ts). `ahead`: the interactive calls queued now. Pure.
 */
export function talkOf(v: RouteView, login: string, repo: string, o: { quiet: boolean; ahead: number }): Talk {
  const changes = ownRunner(v, login, repo, "do", "push").ready;
  const tiers = tiersFor("do", "read-only");
  const st = loginState(v, login, repo, tiers);
  if (st.ok || st.why === "busy") return { state: "own", changes };
  const other = o.quiet ? null : interactiveRoute(v, login, repo, tiers);
  if (other === "busy") return { state: "busy", ahead: o.ahead, changes };
  return { state: other ? "opted-in" : "none", changes };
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
  const talk = (async () => {
    const [v, ahead, quiet] = await Promise.all([loadRouteView(db, now), countQueuedInteractive(db), loadQuiet(db, ids)]);
    return talkOf(v, login, list[0]!.repo, { quiet: quiet.size > 0, ahead });
  })();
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
  return r?.ready === true || (r?.first === null && r.why === "busy");
}

/**
 * The route of one model kind of an item: the approver's or starter's runner first, then the opted-in runners. Ready while one
 * of them can take the task now; opted-in runners whose slots are all taken read `busy`. `redMain`: the item is a red-main PR
 * (the row's mark when absent). `routeAs`: the kind whose opt-in routes a task next() starts of this kind (TaskTrigger.routeAs).
 * A null row is automatic work not yet taken up.
 */
export function runnerRoute(v: RouteView, o: { row: ItemRow | null; repo: string; kind: TaskKind; scope?: TaskScope | null; redMain?: boolean; routeAs?: TaskKind }): RunnerFacts {
  const scope = o.scope ?? null, tiers = tiersFor(o.kind, scope);
  const first = o.row ? firstLogin(o.row) : null;
  const own = first ? ownRunner(v, first, o.repo, o.kind, scope) : null;
  if (own?.ready) return own;
  const as = o.routeAs ? { kind: o.routeAs, scope: null } : { kind: o.kind, scope };
  const opted = loginsOf(v.snapshot).filter((l) => takesUnasked(settingsOf(v.snapshot, l), l, { repo: o.repo, ...as, row: o.row, redMain: o.redMain }));
  const states = opted.map((l) => loginState(v, l, o.repo, tiers));
  if (states.some((x) => x.ok)) return { first, ready: true };
  if (own) return own;
  if (states.some((x) => !x.ok && x.why === "busy")) return { first: null, ready: false, why: "busy" };
  const manual = loginsOf(v.snapshot).some((l) => settingsOf(v.snapshot, l).manualOnly && loginState(v, l, o.repo, tiers).ok);
  return { first: null, ready: false, why: manual ? "manual-only" : "not-opted-in" };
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
 * The login whose runner claims the task now, among the people it belongs to: its requester's own `do` (their own lane, no
 * room), else their question on another user's Interactive slots (asksElsewhere), what a person asked for on their own runner,
 * then the approver's or starter's. Null when none of them can (the task may still go to an opted-in runner). Counts the claim in `v`.
 */
function ownRoute(v: RouteView, task: Task, row: ItemRow, quiet: boolean): Route | null {
  const repo = task.item.repo, tiers = tiersFor(task.kind, task.scope);
  const asked = person(task.requestedBy?.login) ? task.requestedBy!.login : null;
  if (asked && task.kind === "do") {
    const st = loginState(v, asked, repo, tiers);
    if (st.ok || st.why === "busy") return take(v, asked, true);
    const other = asksElsewhere(task.kind, task.scope, quiet) ? interactiveRoute(v, asked, repo, tiers) : null;
    return other && other !== "busy" ? takeInteractive(v, other.login) : null;
  }
  // What a person asked for runs on their own runner first: their request is their permission (owner, 11-24).
  for (const login of [asked, firstLogin(row)]) if (login && loginState(v, login, repo, tiers).ok) return take(v, login, false);
  return null;
}

/**
 * The kind whose opt-in routes a task next() started (TaskTrigger.routeAs). An automatic autorepin a release before routeAs queued
 * has none and routes as a fix-up; drop that fallback after the next deploy after 2026-12-07.
 */
function routeAsOf(task: Task): Exclude<TaskKind, "do"> | undefined {
  if (task.requestedBy !== null) return undefined;
  return task.trigger.routeAs ?? (task.kind === "do" && task.trigger.preset === "autorepin" ? "fix" : undefined);
}

/**
 * An opted-in runner for the task: the login with the most room first, so the work spreads. A person's `do` runs only on their
 * own runner; a task next() started with a `routeAs` kind (the automatic autorepin) goes to runners opted in to that kind.
 * Counts the claim in `v`.
 */
function optedInRoute(v: RouteView, task: Task, row: ItemRow): Route | null {
  const routeAs = routeAsOf(task);
  if (task.kind === "do" && !routeAs) return null;
  const repo = task.item.repo, tiers = tiersFor(task.kind, task.scope);
  const as = routeAs ? { kind: routeAs, scope: null } : { kind: task.kind, scope: task.scope };
  let best: { login: string; room: number } | null = null;
  for (const login of loginsOf(v.snapshot)) {
    if (!takesUnasked(settingsOf(v.snapshot, login), login, { repo, ...as, row })) continue;
    const st = loginState(v, login, repo, tiers);
    if (st.ok && (!best || st.room > best.room)) best = { login, room: st.room };
  }
  return best ? take(v, best.login, false) : null;
}

/**
 * Binds queued tasks to logins, in the order given (heaviest item first): first every task that goes to the runner of a
 * person it belongs to, then the rest to opted-in runners, so a maintainer's own work takes their runner's room before work
 * nobody asked them for (owner, 11-24). A task left out keeps its runner wait. Pure; counts the claims in `v`.
 */
export function routeTasks(v: RouteView, tasks: readonly { task: Task; row: ItemRow; /** A quiet pull request's. */ quiet?: boolean }[]): Map<number, Route> {
  const out = new Map<number, Route>();
  for (const { task, row, quiet } of tasks) {
    const r = ownRoute(v, task, row, quiet ?? false);
    if (r) out.set(task.id, r);
  }
  for (const { task, row } of tasks) {
    if (out.has(task.id)) continue;
    const r = optedInRoute(v, task, row);
    if (r) out.set(task.id, r);
  }
  return out;
}

// ---- a bound call whose runner went away ---------------------------------------------------------------------------------------

/** How long a bound runner must stay unable to take its queued call before the call is given back. */
export const GIVE_BACK_AFTER_MS = 2 * 60_000;
const GIVE_BACK_CHECK_MS = 15_000;

/**
 * For a turn queued for `login`'s runners: a check that returns why the call goes back (none of the login's runners can take
 * it: offline, not ready, quota-held, its harness login refreshing, not claiming, or without the turn's model) once that has
 * held for GIVE_BACK_AFTER_MS, else null. Busy runners keep the call: a slot frees. Given back, the run ends as infra on the
 * runner layer, and after the retry rule's backoff the task is bound again to whichever runner can take it then.
 */
export function giveBackCheck(db: Db, login: string, repo: string, tier: Tier, lane: Lane = "slots"): (nowMs: number) => Promise<string | null> {
  let since: number | null = null, checked = -Infinity, why: RunnerWhy | null = null;
  return async (nowMs) => {
    if (nowMs - checked >= GIVE_BACK_CHECK_MS) {
      checked = nowMs;
      const [snapshot, accepted] = await db.together(() => Promise.all([loadRunnerSnapshot(db, nowMs), acceptedModels(db)]));
      const st = loginState({ snapshot, accepted, pending: new Map(), interactivePending: new Map(), now: nowMs }, login, repo, [tier], lane);
      why = st.ok || st.why === "busy" ? null : st.why;
      if (why === null) since = null;
      else since ??= nowMs;
    }
    return why !== null && since !== null && nowMs - since >= GIVE_BACK_AFTER_MS ? `${login}'s Task Runner can no longer take it (${why})` : null;
  };
}
