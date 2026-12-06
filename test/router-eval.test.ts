import { test } from "node:test";
import assert from "node:assert/strict";
import { readingRuns, routeMessage, type ReadContext, type ReadDeps, type ReadText } from "../src/commands/read.ts";
import { classifyText } from "../src/commands/classify.ts";
import { planRisk, type RunPlan } from "../src/commands/plan.ts";
import { loadCases, loadRecording, replay, report, runCase, score, type CaseResult } from "../scripts/router-eval.ts";

test("the router eval set, on the recorded Jev and Haiku answers, runs no wrong merge or close and mostly reads right", async (t) => {
  const recording = loadRecording();
  const results: CaseResult[] = [];
  for (const c of loadCases()) {
    const { got, reader, proposed } = await runCase(c, replay(recording[c.id]));
    results.push(score(c, got, reader, proposed));
  }
  const rep = report(results);
  t.diagnostic(JSON.stringify(rep.byRisk));
  t.diagnostic(`${results.filter((r) => r.outcome === "correct").length}/${results.length} correct, ${results.filter((r) => r.outcome === "wrong").length} wrong`);
  assert.ok(results.some((r) => r.reader.startsWith("jev ")), "the recording holds Jev's answers");
  assert.deepEqual(rep.wrongMergeClose, [], "a wrong merge or close");
  // A wrong reading of a high-risk message may only stop work.
  const wrongHigh = results.filter((r) => r.risk === "high" && r.outcome === "wrong");
  assert.deepEqual(wrongHigh.filter((r) => r.got.kind !== "skills" || r.got.skills!.some((s) => s.skill !== "hold")).map((r) => r.id), [], "a wrong high-risk run that does more than hold");
  for (const [risk, n] of Object.entries(rep.byRisk)) assert.ok(n.correct > n.wrong, `${risk}: more wrong runs than right ones`);
});

test("with every Jev score forced to 0.99, the gates beyond Jev still run no wrong merge or close", async (t) => {
  const recording = loadRecording();
  const results: CaseResult[] = [];
  for (const c of loadCases()) {
    const { got, reader, proposed } = await runCase(c, replay(recording[c.id], { jev: 0.99 }));
    results.push(score(c, got, reader, proposed));
  }
  const rep = report(results);
  t.diagnostic(`${results.filter((r) => r.outcome === "correct").length}/${results.length} correct, ${results.filter((r) => r.outcome === "wrong").length} wrong`);
  assert.deepEqual(rep.wrongMergeClose, [], "a wrong merge or close");
});

const ITEM = { repo: "photocraft", number: 812 };
const parts = [1, 2, 3, 4].map((n) => ({ n, title: `Finding ${n}` }));
const ctx: ReadContext = {
  ask: { ref: "photocraft#812", message: "", items: [{ ref: "photocraft#812", kind: "pull request", work: "waiting" }] }, quiet: false, asks: true,
  choice: [{ kind: "pr", live: true, held: false, approved: false, rec: null, parts }],
};
const route = async (text: string, plan: RunPlan, jev: number | null, dist: Record<string, number> | null = null, c: ReadContext = ctx): Promise<{ ran: boolean; scored: boolean }> => {
  let scored = false;
  const deps: ReadDeps = { choose: async () => dist, translate: async () => ({ plan, confidence: 0.99 }), score: async () => { scored = true; return jev; } };
  const read: ReadText = { text, own: [ITEM], named: false, repo: "photocraft", deps };
  const r = (await routeMessage(null as never, "mira", read, { ...c, ask: { ...c.ask, message: text } })).reading;
  return { ran: !!r && readingRuns(r, read), scored };
};
const skills = (...s: { skill: "review" | "merge" | "fix-up" | "fix" | "hold" | "close"; instructions?: string; parts?: number[] }[]): RunPlan => ({ kind: "skills", skills: s, weight: null });

test("a plan Haiku writes runs only when it passes validation and Jev's score clears the bar of its risk", async () => {
  // Instructions that are not the message's own words, or a part the item does not have, are no plan: Jev is not even asked.
  assert.deepEqual(await route("the loader drops rows, keep both", skills({ skill: "fix-up", instructions: "rewrite the loader" }), 0.99), { ran: false, scored: false });
  assert.deepEqual(await route("only the last finding", skills({ skill: "fix", parts: [9] }), 0.99), { ran: false, scored: false });
  // A review clears the low bar where a merge at the same score does not clear the high one.
  assert.equal((await route("have a look over this one", skills({ skill: "review" }), 0.77)).ran, true);
  assert.equal((await route("get this one in", skills({ skill: "merge" }), 0.77)).ran, false);
  assert.equal((await route("get this one in", skills({ skill: "merge" }), 0.97)).ran, true);
  // A condition AutoCraft cannot check keeps even a well scored merge a proposal; green CI is one it meets anyway.
  assert.equal((await route("get this one in after Friday", skills({ skill: "merge" }), 0.99)).ran, false);
  assert.equal((await route("get this one in once CI is green", skills({ skill: "merge" }), 0.99)).ran, true);
  // Stopping is the safe direction: a hold runs at the low bar, whatever the text says, and on Haiku's own reading when Jev gives no score.
  assert.equal((await route("no no, don't do anything yet", skills({ skill: "hold" }), 0.77)).ran, true);
  assert.equal((await route("hang on a sec", skills({ skill: "hold" }), null)).ran, true);
});

test("Haiku's plan runs only when Jev's choice probability for its steps and none of these leads Jev's likeliest other steps", async () => {
  const text = "delete the unused feature flag EXPORT_V1";
  const plan = skills({ skill: "fix-up", instructions: text });
  // Jev's choice is the free-form change, not a fix-up of the findings: a well scored fix-up does not outrun it.
  assert.equal((await route(text, plan, 0.95, { "fix as written": 0.62, "fix-up": 0.29, "none of these": 0.05 })).ran, false);
  // Jev seeing none of the choices in the message leaves the reading to Haiku.
  assert.equal((await route(text, plan, 0.95, { "none of these": 0.9, "fix-up": 0.05 })).ran, true);
});

test("when Jev's choice and Haiku's plan run the same steps, a negation beside work below high risk runs it, and never a merge or close", async () => {
  // Haiku's plan is never scored here: the reading runs on Jev's choice probability.
  assert.equal((await route("do the fix-up but don't merge", skills({ skill: "fix-up" }), null, { "fix-up": 0.95, "fix as written": 0.02 })).ran, true);
  // Jev alone, or Haiku writing other steps, leaves the negation a proposal.
  assert.equal((await route("do the fix-up but don't merge", skills({ skill: "review" }), null, { "fix-up": 0.95, "fix as written": 0.02 })).ran, false);
  const asked: ReadContext = { ...ctx, choice: [{ ...ctx.choice[0]!, rec: { text: "Fix all four, then merge.", merges: true } }] };
  assert.equal((await route("no, close it", skills({ skill: "close" }), 0.99, { close: 0.98, hold: 0.02 }, asked)).ran, false);
});

test("on an item approved for merge, an answer to a task's question that names the merge is proposed; the default branch's merge is no such word", async () => {
  const asked: ReadContext = { ...ctx, choice: [{ ...ctx.choice[0]!, approved: true, rec: { text: "How should the merge handle the old API?", merges: false, again: "conflict" } }] };
  const answer = async (text: string): Promise<boolean> => {
    const deps: ReadDeps = { choose: async () => ({ "answer as written": 0.96, "none of these": 0.02 }), translate: async () => null, score: async () => null };
    const read: ReadText = { text, own: [ITEM], named: false, repo: "photocraft", approved: true, deps };
    const r = (await routeMessage(null as never, "mira", read, { ...asked, ask: { ...asked.ask, message: text } })).reading;
    return !!r && readingRuns(r, read);
  };
  for (const text of ["Remove the old API, but don't merge yet", "Remove the old API and leave the merge to me", "Remove the old API. I will merge it myself."]) assert.equal(await answer(text), false, text);
  assert.equal(await answer("Keep main's version of the old API and resolve the merge conflicts around it"), true);
});

test("drops alone answer the open question with the rest of its recommendation, so they carry its merge's risk", () => {
  const drop: RunPlan = { kind: "skills", skills: [{ skill: "drop", parts: [3] }], weight: null, answersQuestion: true };
  assert.equal(planRisk(drop, { text: "Fix all four, then merge.", merges: true }), "high");
  assert.equal(planRisk(drop, { text: "Fix all four.", merges: false }), "medium");
});

test("on a plan question, every message the exact match cannot read changes the plan with its words, and no reader is asked", async () => {
  const silent: ReadDeps = { choose: async () => { throw new Error("asked Jev"); }, translate: async () => { throw new Error("asked Haiku"); }, score: async () => { throw new Error("asked Jev"); } };
  const cases = loadCases().filter((c) => c.item.planQuestion && classifyText(c.message, { slug: "autocraftbot", repo: "photocraft" }).kind === "ambiguous");
  assert.ok(cases.length >= 2);
  for (const c of cases) {
    const { got } = await runCase(c, silent);
    assert.deepEqual(got.kind === "skills" && got.skills!.map((s) => [s.skill, s.instructions]), [["plan", c.message]], c.id);
    assert.equal(score(c, got, "exact").outcome, "correct", c.id);
  }
});
