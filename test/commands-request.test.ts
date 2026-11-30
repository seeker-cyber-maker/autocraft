import { test } from "node:test";
import assert from "node:assert/strict";
import { applyCommands, seenHeadOf } from "../src/commands/apply.ts";
import { readMessage, request, type RequestOptions, type RequestStore } from "../src/commands/request.ts";
import type { Request } from "../src/commands/contract.ts";
import type { Facts, ItemEvent, ItemRow, Part, Question, Reduced, View } from "../src/item/contract.ts";

const ITEM = { repo: "photocraft", number: 12 };
const AT = "2026-11-29T10:00:00.000Z";

const part = (n: number, title: string): Part => ({ n, title, source: "review", blocking: false, state: "listed" });

function rowOf(o: Partial<ItemRow> = {}): ItemRow {
  return {
    item: ITEM, kind: "pr", state: "idle", goal: null, fullReview: false, started: null, approved: null, acceptedHead: null, seenHead: null, weight: 5,
    parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null, mergeRefused: null, triesSince: null, wait: null,
    parked: null, prNumber: null, redMain: null, ignored: [], version: 1, updatedAt: AT, ...o,
  };
}

function recommendation(): Question {
  return {
    id: 7, item: ITEM, kind: "recommendation", text: "Fix 1 and 2, then merge?", recommendation: [{ word: "fix", parts: [1, 2] }, { word: "merge", fullReview: false }],
    options: [], cause: { kind: "recommendation", head: "h1", taskId: 3 }, taskId: 3, askedAt: AT, inbox: ["mira"], state: "open",
  };
}

const factsOf = (row: ItemRow, question: Question | null): Facts =>
  ({ item: ITEM, kind: "pr", row, question, live: { pushing: null, readOnly: [] }, github: { head: "h1", author: "dev" } }) as unknown as Facts;

/** A store over one item; the reducer stand-in applies a command or answer the way the reducer does and records the event. */
function world(row: ItemRow, question: Question | null, o: { asked?: Question } = {}) {
  const events: ItemEvent[] = [];
  const notes: string[][] = [];
  const queued: { item: { repo: string; number: number }; key: string }[] = [];
  let state = { row, question };
  const store: Partial<RequestStore> = {
    enabled: async () => true,
    tracked: async () => new Set(["photocraft"]),
    facts: async () => factsOf(state.row, state.question),
    question: async (_db, id) => (o.asked?.id === id ? o.asked : null),
    questions: async () => (o.asked ? [o.asked] : []),
    quiet: async () => new Set(),
    refusal: async () => null,
    reduce: async (_db, e) => {
      events.push(e);
      if ((e.kind === "command" || e.kind === "answer") && e.commands) {
        const q = e.kind === "answer" ? state.question : null;
        state = { row: applyCommands(state.row, e.commands, e.by, { question: q, head: "h1", seenHead: seenHeadOf(e), live: { pushing: null, readOnly: [] } }).row, question: e.kind === "answer" ? null : state.question };
      }
      return {} as Reduced;
    },
    view: async () => ({}) as View,
    ownRunner: async () => ({ first: "mira", ready: true }),
    talk: async () => ({ state: "own", changes: true }),
    audience: async (_db, _repo, logins) => ({ to: [...logins], refused: [] }),
    note: async (_db, n) => { notes.push([...n.to]); },
    queueReading: async (_db, m) => { queued.push(m); },
    message: async (_db, item, key) => (events.find((e) => e.kind === "message" && e.key === key && e.item.number === item.number) as Extract<ItemEvent, { kind: "message" }> | undefined) ?? null,
    applied: async (_db, item, key) => events.some((e) => e.key === key && e.item.number === item.number),
    said: async (_db, item, key) => (events.some((e) => e.key === key && e.item.number === item.number && e.kind === "command") ? { line: "Approved for merge by mira.", ran: true } : null),
    write: async (_db, fn) => await fn(),
    slug: async () => [],
  };
  return { store, events, notes, queued, now: () => state };
}

/** The dashboard's options (src/dash/api/v2/request.ts). */
const DASHBOARD: RequestOptions = { replyLater: true, notes: true, chatItem: true, refuseWithoutRunner: true };

const send = (text: string, w: ReturnType<typeof world>, extra: Partial<Request> = {}, o: RequestOptions = {}) =>
  request(null as never, { actor: { login: "mira", githubId: 1 }, on: ITEM, items: [], text, via: "github", ...extra }, { store: w.store, readers: false, now: () => AT, ...o });

test("merge approves without a full review; review and merge asks for one first", async () => {
  const a = world(rowOf(), null);
  const ra = await send("merge", a);
  assert.equal(ra.kind, "applied");
  assert.equal(a.events[0]!.kind, "command");
  assert.deepEqual([a.now().row.goal, a.now().row.approved?.login, a.now().row.fullReview], ["merge", "mira", false]);

  const b = world(rowOf(), null);
  await send("review and merge", b);
  assert.deepEqual([b.now().row.goal, b.now().row.approved?.login, b.now().row.fullReview], ["merge", "mira", true]);
});

test("fix 1, drop 2, then merge answers the open recommendation as written", async () => {
  const w = world(rowOf({ goal: "review", state: "asking", parts: [part(1, "Seam normals"), part(2, "Export dialog"), part(3, "Lint")] }), recommendation());
  const r = await send("fix 1, drop 2, then merge", w);
  assert.equal(r.kind, "applied");
  const e = w.events[0]!;
  assert.equal(e.kind, "answer");
  assert.equal(e.kind === "answer" && e.questionId, 7);
  const row = w.now().row;
  assert.deepEqual(row.parts.map((p) => p.state), ["planned", "dropped", "listed"]);
  assert.equal(row.parts[1]!.droppedBy, "mira");
  assert.deepEqual([row.goal, row.approved?.login], ["merge", "mira"]);
});

test("an ambiguous answer runs nothing and is kept on the question", async () => {
  const before = rowOf({ goal: "review", state: "asking", parts: [part(1, "Seam normals")] });
  const w = world(before, recommendation());
  const r = await send("maybe merge it?", w);
  assert.equal(r.kind, "ambiguous");
  assert.ok(r.kind === "ambiguous" && r.line.length > 0);
  assert.equal(w.events.length, 1);
  const e = w.events[0]!;
  assert.ok(e.kind === "answer" && e.commands === null);
  assert.deepEqual(w.now().row, before);
});

test("a second answer to an answered question is refused", async () => {
  const answered: Question = { ...recommendation(), state: "answered", answer: { by: { login: "ola", at: AT, via: "discord" }, text: "yes", commands: [{ word: "yes" }] } };
  const w = world(rowOf({ goal: "merge", state: "working", approved: { login: "ola", at: AT, via: "discord" } }), null, { asked: answered });
  const named = await send("yes", w, { questionId: 7 });
  assert.equal(named.kind, "refused");
  assert.equal(named.kind === "refused" && named.code, "already-answered");
  const bare = await send("drop 1", w, { questionId: 7 });
  assert.equal(bare.kind === "refused" && bare.code, "already-answered");
  assert.equal(w.events.length, 0);
});

test("a merge accepts the head the person saw, so a later push is reviewed", async () => {
  const w = world(rowOf(), null);
  await send("merge", w, { head: "h0" } as Partial<Request>);
  assert.equal(seenHeadOf(w.events[0]!), "h0");
  assert.equal(w.now().row.acceptedHead, "h0");
});

test("a yes to the approver's lost access approves in the answerer's name", async () => {
  const lost: Question = {
    id: 9, item: ITEM, kind: "cannot", text: "ola no longer has write access.", recommendation: [{ word: "merge", fullReview: false }], options: [],
    cause: { kind: "cannot", head: "h1", rule: "approver-access" }, taskId: null, askedAt: AT, inbox: ["mira"], state: "open",
  };
  const ola = { login: "ola", at: AT, via: "discord" as const };
  const w = world(rowOf({ goal: "merge", state: "asking", started: ola, approved: ola }), lost);
  await send("yes", w);
  assert.equal(w.now().row.approved?.login, "mira");
});

test("close on several items makes one effect per item", () => {
  const by = { login: "mira", at: AT, via: "dashboard" as const };
  const keys = [12, 13].map((number) =>
    applyCommands(rowOf({ item: { repo: "photocraft", number } }), [{ word: "close" }, { word: "ask-author" }], by, { question: null, head: "h1", live: { pushing: null, readOnly: [] }, author: "dev" }).effects.map((e) => e.key));
  assert.equal(new Set(keys.flat()).size, 4);
});

test("a question from the dashboard with no Task Runner of the sender's own is refused at once; commands still run", async () => {
  const offline = (w: ReturnType<typeof world>) => { w.store.ownRunner = async () => ({ first: "mira", ready: false, why: "offline" }); return w; };
  const q = offline(world(rowOf(), null));
  const r = await send("why does the export drop the alpha channel?", q, { via: "dashboard" }, DASHBOARD);
  assert.equal(r.kind, "refused");
  assert.equal(r.kind === "refused" && r.code, "no-runner");
  assert.equal(q.events.length, 0);

  const m = offline(world(rowOf(), null));
  assert.equal((await send("merge", m, { via: "dashboard" }, DASHBOARD)).kind, "applied");

  // On GitHub (no refuseWithoutRunner) the question waits on the item for the sender's runner.
  const g = offline(world(rowOf(), null));
  assert.equal((await send("ask why does the export drop the alpha channel?", g)).kind, "applied");
});

test("on a surface that takes a late reply, text the parser cannot read is recorded at once and its read job answers it once", async () => {
  const w = world(rowOf(), null);
  w.store.talk = async () => ({ state: "busy", ahead: 2, changes: false });
  const readers = { choose: async () => null, translate: async () => ({ command: "merge", confidence: 0.9 }), score: async () => 0.97 };
  const r = await request(null as never, { actor: { login: "mira", githubId: 1 }, on: ITEM, items: [], text: "get this in", via: "dashboard" }, { ...DASHBOARD, store: w.store, now: () => AT, readers });
  assert.equal(r.kind, "waiting");
  assert.deepEqual(w.events.map((e) => e.kind), ["message"]);
  assert.deepEqual(w.queued.map((q) => q.key), [r.kind === "waiting" ? r.said : ""], "the reading is a job keyed by the message");
  await readMessage(null as never, w.queued[0]!, { store: w.store, now: () => AT, readers });
  assert.deepEqual(w.events.map((e) => e.kind), ["message", "command", "reply"]);
  const reply = w.events[2]!;
  assert.equal(reply.kind === "reply" && reply.to, r.kind === "waiting" && r.said);
  assert.equal(w.now().row.goal, "merge");
  // A job that resumes after a restart finds the reply and applies nothing again.
  await readMessage(null as never, w.queued[0]!, { store: w.store, now: () => AT, readers });
  assert.equal(w.events.length, 3);

  // A job that stopped after it applied the reading, before it replied, answers with what ran and reads nothing again.
  w.events.pop();
  let reads = 0;
  await readMessage(null as never, w.queued[0]!, { store: w.store, now: () => AT, readers: { ...readers, translate: async () => (reads++, { command: "merge", confidence: 0.9 }) } });
  assert.equal(reads, 0);
  assert.deepEqual(w.events.map((e) => e.kind), ["message", "command", "reply"]);
  assert.equal(w.events[2]!.kind === "reply" && w.events[2]!.text, "Approved for merge by mira.");
});

test("a replayed surface message is recorded and read once, and its reply goes to the surface once, from the first item", async () => {
  const w = world(rowOf(), null);
  w.store.facts = async (_db, item) => factsOf({ ...w.now().row, item }, null);
  w.store.tracked = async () => new Set(["photocraft"]);
  const readers = { choose: async () => null, translate: async () => ({ command: "hold", confidence: 0.9 }), score: async () => 0.97 };
  const items = [ITEM, { repo: "photocraft", number: 13 }];
  const sent = () => request(null as never, { actor: { login: "mira", githubId: 1 }, on: null, items, text: "pause these two", via: "discord", replyTo: "discord:1/2/3" },
    { store: w.store, now: () => AT, readers, replyLater: true });
  const [a, b] = [await sent(), await sent()];
  assert.equal(a.kind === "waiting" && b.kind === "waiting" && a.said === b.said, true, "the same message key");
  assert.deepEqual(w.events.map((e) => e.kind), ["message", "message"]);
  assert.equal(w.queued.length, 1);
  await readMessage(null as never, w.queued[0]!, { store: w.store, now: () => AT, readers });
  const replies = w.events.filter((e): e is Extract<ItemEvent, { kind: "reply" }> => e.kind === "reply");
  assert.equal(replies.length, 2);
  assert.deepEqual(replies.map((r) => !!r.replyTo), [true, false]);
  assert.deepEqual(replies[0]!.replyTo?.items?.map((x) => x.item.number), [12, 13]);
});

test("with no Task Runner that can read, plain commands run, free text is read and says no Task Runner was free; a note to a person runs nothing and needs none", async () => {
  const none = (w: ReturnType<typeof world>) => { w.store.talk = async () => ({ state: "none", changes: false }); return w; };
  const opts = (w: ReturnType<typeof world>) => ({ ...DASHBOARD, store: w.store, now: () => AT, readers: { choose: async () => null, translate: async () => "no-runner" as const, score: async () => null } });
  const ask = (w: ReturnType<typeof world>, text: string) => request(null as never, { actor: { login: "mira", githubId: 1 }, on: ITEM, items: [], text, via: "dashboard" }, opts(w));

  const free = none(world(rowOf(), null));
  const r = await ask(free, "get this in");
  assert.equal(r.kind, "waiting");
  await readMessage(null as never, free.queued[0]!, opts(free));
  const reply = free.events.at(-1)!;
  assert.match(reply.kind === "reply" ? reply.text : "", /Task Runner/);
  assert.equal(free.now().row.goal, null);
  assert.equal((await ask(none(world(rowOf(), null)), "merge")).kind, "applied");

  const n = none(world(rowOf(), null));
  const noted = await ask(n, "@lee can you merge this when you are back?");
  assert.equal(noted.kind, "noted");
  assert.deepEqual(n.notes, [["lee"]]);
  assert.deepEqual(n.events.map((e) => e.kind), ["note"]);
  assert.equal(n.now().row.goal, null);
  // A message to the app is no note.
  assert.equal((await request(null as never, { actor: { login: "mira", githubId: 1 }, on: ITEM, items: [], text: "@autocraftbot merge", via: "dashboard" }, { ...opts(n), slug: "autocraftbot" })).kind, "applied");
});

test("a note goes only to the people who may read the item, and the reply names the others", async () => {
  const w = world(rowOf(), null);
  w.store.audience = async (_db, _repo, logins) => ({ to: logins.filter((l) => l !== "stranger"), refused: logins.filter((l) => l === "stranger") });
  const note = (text: string) => request(null as never, { actor: { login: "mira", githubId: 1 }, on: ITEM, items: [], text, via: "dashboard" }, { ...DASHBOARD, store: w.store, readers: false, now: () => AT });

  const r = await note("@lee @stranger the export is fixed");
  assert.equal(r.kind, "noted");
  assert.deepEqual(w.notes, [["lee"]]);
  assert.ok(r.kind === "noted" && r.line.includes("@stranger"));
  const e = w.events[0]!;
  assert.deepEqual(e.kind === "note" && e.to, ["lee"]);

  const alone = await note("@stranger look at this");
  assert.equal(alone.kind, "refused");
  assert.ok(alone.kind === "refused" && alone.line.includes("@stranger"));
  assert.equal(w.events.length, 1);
});

test("ignore drops a link to a pull request the item waits on, and is refused for one it does not", async () => {
  const a = world(rowOf(), null);
  a.store.facts = async () => ({ ...factsOf(a.now().row, null), links: { waitsOn: [{ item: { repo: "lib", number: 212 }, source: "body", state: "open", pin: null, head: null, atHead: true, repinRan: false }], neededBy: [], neededByPeople: [], depsUnread: false } }) as Facts;
  const r = await send("ignore lib#212", a);
  assert.equal(r.kind, "applied");
  const e = a.events[0]!;
  assert.ok(e.kind === "command" && e.commands.some((c) => c.word === "ignore" && c.target === "lib#212"));
  const other = await send("ignore lib#213", a);
  assert.notEqual(other.kind, "applied", "a pull request the item does not wait on is refused");
  assert.equal(a.events.length, 1);
});
