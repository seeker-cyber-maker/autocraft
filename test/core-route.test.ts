import { test } from "node:test";
import assert from "node:assert/strict";
import { routeTasks, runnerRoute, talkOf, type RouteView } from "../src/runner/core-route.ts";
import { AUTO_RULE, type ItemRow } from "../src/item/contract.ts";
import type { Task, TaskKind } from "../src/task/contract.ts";
import type { RunnerRow, UserSettings } from "../src/data/runners/types.ts";

const NOW = Date.parse("2026-11-29T18:00:00Z");
const T = new Date(NOW).toISOString();
const by = (login: string) => ({ login, at: T, via: "github" as const });

const runner = (login: string, o: Partial<RunnerRow> = {}): RunnerRow => ({
  tokenId: login.length * 100 + (o.tokenId ?? 0), login, role: "maintainer", label: null, machine: null, helperVersion: null, createdAt: T, expiresAt: "2027-01-01T00:00:00Z",
  canAgent: true, canAnswer: true, readiness: "ready", until: null, reason: null, harness: "claude", models: { top: "claude-opus-4", mid: "claude-sonnet-4", small: "claude-haiku-4" },
  reserve: null, usage: null, reportedAt: NOW - 10_000, slots: 4, busy: 0, lastError: null, idleClaimAt: NOW - 5_000, idleTiers: null, idleRepos: null, loginRenewsAt: null,
  leased: 0, ownLaneLeased: 0, beatAt: null, ...o,
});
const settings = (o: Partial<UserSettings> = {}): UserSettings => ({
  reserve: { fiveHour: 20, weekly: 20 }, repos: [], maxCalls: null, interactiveSlots: null, manualOnly: false, skipTasks: [], taskItems: "all", runnerPrivate: false,
  fixRedMain: false, fixRedMainRepos: [], ...o,
});
const view = (runners: RunnerRow[], set: Record<string, Partial<UserSettings>> = {}, pending: Record<string, number> = {}): RouteView => ({
  snapshot: {
    at: NOW, runners, settings: new Map(Object.entries(set).map(([l, s]) => [l, settings(s)])), cooled: new Map(), denied: new Set(),
    leasedByLogin: new Map(runners.map((r) => [r.login, { leased: r.leased, interactive: 0, bound: 0, asks: 0 }])), started: { live: [], prs: [] },
  },
  accepted: { top: ["opus"], mid: ["sonnet"], small: ["haiku"] }, pending: new Map(Object.entries(pending)), interactivePending: new Map(), now: NOW,
});
const row = (n: number, o: Partial<ItemRow> = {}): ItemRow => ({
  item: { repo: "app", number: n }, kind: "pr", state: "waiting", goal: "merge", fullReview: false, started: by("mira"), approved: by("mira"),
  acceptedHead: "h", seenHead: "h", weight: 5, parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null, mergeRefused: null,
  triesSince: null, wait: null, parked: null, prNumber: null, redMain: null, ignored: [], version: 1, updatedAt: T, ...o,
});
const auto = { started: by(AUTO_RULE), approved: by(AUTO_RULE) };
const task = (id: number, kind: TaskKind, o: Partial<Task> = {}): Task => ({
  id, item: { repo: "app", number: id }, kind, scope: kind === "review" ? "full" : null, pushes: kind !== "review", instruction: null, trigger: {} as Task["trigger"],
  requestedBy: null, headAtStart: "h", state: "queued", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null,
  createdAt: T, endedAt: null, ...o,
});
const routed = (v: RouteView, ...xs: { task: Task; row: ItemRow }[]) => Object.fromEntries([...routeTasks(v, xs)].map(([id, r]) => [id, r.login]));

test("a runner takes a task only while it can run it: a maintainer's, claiming, with the task's models and a free slot", () => {
  const review = { task: task(1, "review"), row: row(1) };
  assert.deepEqual(routed(view([runner("mira")]), review), { 1: "mira" });
  // Each of these leaves the approver's runner out, and the wait names why.
  const cases: [Partial<RunnerRow>, string][] = [
    [{ models: { mid: "claude-sonnet-4" } }, "no-model"],
    [{ idleClaimAt: NOW - 10 * 60_000, beatAt: null }, "not-ready"],
    [{ readiness: "quota-held" }, "quota-held"],
    [{ loginRenewsAt: NOW + 10 * 60_000 }, "login-refresh"],
    [{ slots: 2, leased: 1 }, "busy"],
    [{ reportedAt: NOW - 60 * 60_000 }, "offline"],
  ];
  for (const [o, why] of cases) {
    const v = view([runner("mira", o)]);
    assert.deepEqual(routed(v, review), {}, why);
    assert.deepEqual([runnerRoute(v, { row: review.row, repo: "app", kind: "review" }).ready, runnerRoute(v, { row: review.row, repo: "app", kind: "review" }).why], [false, why]);
  }
  // A viewer's runner takes nothing, even work it opted in for.
  assert.deepEqual(routed(view([runner("lee", { role: "viewer" })]), { task: task(2, "review"), row: row(2, auto) }), {});
  // A pushing task also needs the push check's model on the same login.
  assert.deepEqual(routed(view([runner("lee", { models: { mid: "claude-sonnet-4" } })]), { task: task(3, "fix"), row: row(3, auto) }), {});
});

test("slots count every lease and every task bound to the login that has no lease yet", () => {
  // Four slots less the fast lane: three. One leased call (any call, a Discord one too) and one bound run leave one.
  const v = view([runner("mira", { leased: 1 })], {}, { mira: 1 });
  assert.deepEqual(routed(v, { task: task(1, "review"), row: row(1) }, { task: task(2, "review"), row: row(2) }), { 1: "mira" });
  // Max calls at once caps it too.
  const capped = view([runner("mira")], { mira: { maxCalls: 1 } }, { mira: 1 });
  assert.deepEqual(routed(capped, { task: task(1, "review"), row: row(1) }), {});
});

test("a maintainer's own work takes their runner before heavier work nobody asked them for", () => {
  const v = view([runner("mira", { slots: 2 })]);
  const theirs = { task: task(1, "review"), row: row(1, { weight: 2 }) };
  const automatic = { task: task(2, "review"), row: row(2, { ...auto, weight: 10 }) };
  assert.deepEqual(routed(v, automatic, theirs), { 1: "mira" });
});

test("opted-in runners go by My tasks per kind, the item choice and Manual only; Fix red main covers every task of the red-main PR", () => {
  const auto3 = (kind: TaskKind) => ({ task: task(3, kind), row: row(3, auto) });
  const lee = [runner("lee")];
  assert.deepEqual(routed(view(lee, { lee: { skipTasks: ["fixup"] } }), auto3("review")), { 3: "lee" });
  assert.deepEqual(routed(view(lee, { lee: { skipTasks: ["fixup"] } }), auto3("ci-fix")), {});
  // Started items only: the automatic rule's work is nobody's started work; a person's is.
  assert.deepEqual(routed(view(lee, { lee: { taskItems: "started" } }), auto3("review")), {});
  assert.deepEqual(routed(view([runner("lee")], { lee: { taskItems: "started" } }), { task: task(4, "review"), row: row(4, { started: by("mira"), approved: by("mira") }) }), { 4: "lee" });
  // Only mine: an item someone else approved is not theirs.
  assert.deepEqual(routed(view([runner("lee")], { lee: { taskItems: "mine" } }), { task: task(4, "review"), row: row(4) }), {});
  assert.equal(runnerRoute(view(lee, { lee: { manualOnly: true } }), { row: row(3, auto), repo: "app", kind: "review" }).why, "manual-only");
  const red = (kind: TaskKind) => ({ task: task(5, kind), row: row(5, { ...auto, redMain: [{ id: "t", check: "test" }] }) });
  const fixer = { lee: { manualOnly: true, skipTasks: ["review", "fixup"], fixRedMain: true } };
  for (const kind of ["review", "ci-fix", "conflict"] as const) assert.deepEqual(routed(view(lee, fixer), red(kind)), { 5: "lee" }, kind);
  assert.deepEqual(routed(view(lee, fixer), auto3("review")), {});
});

test("a question the sender's runner cannot take goes to another user's Interactive slots; a change, a quiet item or no opt-in never does", () => {
  const ask = (scope: "read-only" | "push", quiet = false) => ({ task: task(1, "do", { scope, pushes: scope === "push", requestedBy: by("mira") }), row: row(1), quiet });
  const offline = runner("mira", { reportedAt: NOW - 60 * 60_000 });
  const v = () => view([offline, runner("lee"), runner("ola")], { lee: { interactiveSlots: 1 } });
  const r = routeTasks(v(), [ask("read-only")]).get(1);
  assert.deepEqual([r?.login, r?.interactive], ["lee", true]);
  assert.equal(routeTasks(v(), [ask("push")]).get(1), undefined);
  assert.equal(routeTasks(v(), [ask("read-only", true)]).get(1), undefined);
  assert.equal(routeTasks(view([offline, runner("ola")]), [ask("read-only")]).get(1), undefined);
  assert.equal(routeTasks(view([offline, runner("ola", { role: "operator" })]), [ask("read-only")]).get(1), undefined, "an operator's default slot serves Discord calls only");
  // The composer's state says the same, and a full Interactive lane reads busy.
  assert.equal(talkOf(v(), "mira", "app", { quiet: false, ahead: 0 }).state, "opted-in");
  assert.equal(talkOf(view([offline, runner("ola")]), "mira", "app", { quiet: false, ahead: 0 }).state, "none");
  const full = v();
  full.interactivePending.set("lee", 1);
  assert.deepEqual(talkOf(full, "mira", "app", { quiet: false, ahead: 2 }), { state: "busy", ahead: 2, changes: false });
  assert.equal(routeTasks(full, [ask("read-only")]).get(1), undefined);
});
