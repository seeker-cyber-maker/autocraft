// run_skill: a structured skill request applies the same commands as the equivalent words, with the same confirmation line,
// and its instructions are never read for command words. A name that is no skill sends nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyCommands, seenHeadOf } from "../src/commands/apply.ts";
import { request, type RequestStore } from "../src/commands/request.ts";
import type { Facts, ItemEvent, ItemRow, Reduced, View } from "../src/item/contract.ts";
import { runSkillV2 } from "../src/dash/mcp/v2.ts";
import { skillCommands } from "../src/commands/skill.ts";
import type { User } from "../src/dash/types.ts";

const ITEM = { repo: "photocraft", number: 12 };
const AT = "2026-12-01T10:00:00.000Z";
const USER = { login: "mira", role: "maintainer", canWrite: async () => true } as unknown as User;

function world() {
  let row: ItemRow = {
    item: ITEM, kind: "pr", state: "idle", goal: null, fullReview: false, started: null, approved: null, acceptedHead: null, seenHead: null, weight: 5,
    parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null, mergeRefused: null, triesSince: null, wait: null,
    parked: null, prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 1, updatedAt: AT,
  };
  const events: ItemEvent[] = [];
  const store: Partial<RequestStore> = {
    enabled: async () => true,
    tracked: async () => new Set(["photocraft"]),
    facts: async () => ({ item: ITEM, kind: "pr", row, question: null, live: { pushing: null, readOnly: [] }, github: { head: "h1", author: "dev" }, review: { fullCovered: false, recommendation: null } }) as unknown as Facts,
    question: async () => null,
    questions: async () => [],
    quiet: async () => new Set(),
    refusal: async () => null,
    reduce: async (_db, e) => {
      events.push(e);
      if (e.kind === "command" && e.commands) row = applyCommands(row, e.commands, e.by, { question: null, head: "h1", seenHead: seenHeadOf(e), live: { pushing: null, readOnly: [] } }).row;
      return {} as Reduced;
    },
    view: async () => ({}) as View,
    ownRunner: async () => ({ first: "mira", ready: true }),
    write: async (_db, fn) => await fn(),
  };
  return { store, events, row: () => row };
}

const opts = (w: ReturnType<typeof world>) => ({ store: w.store, readers: false as const, now: () => AT });

test("run_skill applies the skill as its words would, with the same confirmation, and a name that is no skill sends nothing", async () => {
  const words = "merge main first, then rename the flag to --strict";
  const s = world();
  const r = await runSkillV2(null as never, USER, { items: [ITEM], skill: "fix-up", instructions: words, approveMerge: true }, opts(s));
  assert.ok(r.ok && r.text.length > 0);
  const said = s.events.find((e) => e.kind === "command");
  assert.ok(said && said.kind === "command");
  assert.deepEqual(said.commands?.find((c) => c.word === "do"), { word: "do", instructions: words, form: "push" });
  assert.deepEqual([s.row().goal, s.row().approved?.login], ["merge", "mira"]);

  const t = world();
  const typed = await request(null as never, { actor: { login: "mira", githubId: null }, on: ITEM, items: [], text: `fix-up and merge: ${words}`, via: "agent" }, { ...opts(t), refuseWithoutRunner: true });
  assert.equal(typed.kind, "applied");
  assert.equal(r.text, typed.kind === "applied" ? typed.items.map((x) => x.line).join("\n") : "");

  const p = world();
  const none = await runSkillV2(null as never, USER, { items: [ITEM], skill: "deploy" }, opts(p));
  assert.equal(none.ok, false);
  assert.equal(p.events.length, 0);
});

test("run_skill runs plan and its sequences, the merge approval carried into the plan", () => {
  const plan = (name: string, a: { instructions?: string; approveMerge?: boolean } = {}) => {
    const r = skillCommands(name, a, "photocraft");
    return r.ok ? r.commands : r.line;
  };
  assert.deepEqual(plan("review and plan and merge"), [{ word: "plan", reviewFirst: true, thenMerge: true }]);
  assert.deepEqual(plan("review and plan", { instructions: "keep the old flag" }), [{ word: "plan", reviewFirst: true, instructions: "keep the old flag" }]);
  assert.deepEqual(plan("plan", { instructions: "keep the old flag", approveMerge: true }), [{ word: "plan", instructions: "keep the old flag", thenMerge: true }]);
});

test("run_skill on a list of items applies the skill to each, a short reference completed with each item's own repo", async () => {
  const s = world();
  s.store.tracked = async () => new Set(["photocraft", "soundcraft"]);
  const items = [ITEM, { repo: "photocraft", number: 13 }, { repo: "soundcraft", number: 4 }];
  const r = await runSkillV2(null as never, USER, { items, skill: "close", instructions: "duplicate of #5" }, opts(s));
  assert.ok(r.ok);
  const said = s.events.filter((e) => e.kind === "command");
  assert.deepEqual(said.map((e) => `${e.item.repo}#${e.item.number}`).sort(), ["photocraft#12", "photocraft#13", "soundcraft#4"]);
  for (const e of said) assert.deepEqual(e.kind === "command" ? e.commands?.find((c) => c.word === "close") : null, { word: "close", reason: { as: "duplicate", of: { repo: e.item.repo, number: 5 } } });
});

test("run_skill on items in several repos goes on after one repo's request fails, and says that repo's items may have run", async () => {
  const s = world();
  s.store.tracked = async () => new Set(["photocraft", "soundcraft", "fontcraft"]);
  const facts = s.store.facts!;
  s.store.facts = async (db, key, now) => { if (key.repo === "soundcraft") throw new Error("database locked"); return await facts(db, key, now); };
  const logged = console.error;
  console.error = () => {};
  try {
    const r = await runSkillV2(null as never, USER, { items: [ITEM, { repo: "soundcraft", number: 4 }, { repo: "fontcraft", number: 9 }], skill: "merge" }, opts(s));
    assert.ok(r.ok);
    assert.deepEqual(s.events.filter((e) => e.kind === "command").map((e) => e.item.repo).sort(), ["fontcraft", "photocraft"]);
    assert.match(r.text, /soundcraft: .*may have run/);
  } finally {
    console.error = logged;
  }
});
