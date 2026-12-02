import assert from "node:assert/strict";
import { test } from "node:test";
import type { View } from "../src/item/contract.ts";
import { MARKER, QUEUE_EXACT, statusText } from "../src/prstatus/status.ts";

const base: View = {
  item: { repo: "r", number: 7 }, kind: "pr", state: "waiting", label: "Waiting", line: "Waiting for CI.", headline: "Waiting for CI.", delayed: false, goal: "merge", fullReview: false,
  weight: 5, reviewed: false, people: { startedBy: "ann", approvedBy: "ann", heldBy: null, answeredBy: null }, question: null, parts: [], task: null, queue: null, link: null, plan: null, planned: false, history: [],
};
const o = { slug: "bot", base: null };

test("a place past the exact range does not change the comment, a place inside it does", () => {
  const at = (place: number): string => statusText({ ...base, queue: { place, of: 99, batch: null } }, o).line;
  assert.equal(at(QUEUE_EXACT + 1), at(QUEUE_EXACT + 40));
  assert.notEqual(at(1), at(2));
});

test("an open question shows what a yes runs and how to answer", () => {
  const v: View = { ...base, state: "asking", label: "Needs answer", question: { id: 1, kind: "recommendation", text: "Merge?", yesRuns: [{ word: "merge", fullReview: false }], yesLine: "merge", options: [] } };
  const s = statusText(v, o);
  assert.match(s.body, /@bot yes/);
  assert.ok(s.body.endsWith(MARKER));
  assert.ok(!s.line.includes(MARKER));
  // A proposal of a message sent off GitHub quotes that message: it stays off the public comment.
  const off = statusText({ ...v, question: { ...v.question!, text: "I read this as `fix-up: the private words`.", offGithub: true } }, o);
  assert.doesNotMatch(off.body, /private words/);
});

test("the GitHub comment shows the state's headline, not its whole sentence, and a headline that is only the label once", () => {
  const o = { slug: "bot", base: null };
  const working = statusText({ ...base, state: "working", label: "Working", line: "Implementing the issue (on mira's Task Runner); ends when the run finishes.", headline: "Implementing the issue." }, o).line;
  assert.ok(working.startsWith("**Working.** Implementing the issue."));
  assert.ok(!/Task Runner|ends when/.test(working));
  assert.match(statusText({ ...base, state: "merged", label: "Merged", line: "Merged.", headline: "Merged." }, o).line, /^\*\*Merged\.\*\*\n/);
});


test("the comment names each person once, with every role they hold", () => {
  const line = (people: View["people"]): string => statusText({ ...base, people }, o).line;
  const same = line({ startedBy: "ann", approvedBy: "ann", heldBy: null, answeredBy: null });
  assert.equal(same.match(/ann/g)?.length, 1);
  const two = line({ startedBy: "ann", approvedBy: "bob", heldBy: "ann", answeredBy: null });
  assert.equal(two.match(/ann/g)?.length, 1);
  assert.equal(two.match(/bob/g)?.length, 1);
});

test("the comment ends with the commands that fit the item's state, and none once merged", () => {
  const idle: View = { ...base, state: "idle", label: "Not started", goal: null, people: { startedBy: null, approvedBy: null, heldBy: null, answeredBy: null } };
  const part = (state: "planned" | "fixed") => ({ n: 1, title: "x", source: "review" as const, blocking: false, state });
  const body = (v: View): string => statusText(v, { slug: "bot", base: "https://x.example" }).body;
  const tail = (b: string): string => b.replace(MARKER, "").trim().split("\n").at(-1)!;
  assert.match(tail(body(idle)), /@bot <command>.*`review`, `review and merge`, `merge`$/);
  assert.match(tail(body({ ...idle, parts: [part("planned")] })), /`fix-up`, `fix-up and merge`, `merge`$/);
  assert.match(tail(body({ ...idle, parts: [part("fixed")] })), /: `merge`$/);
  assert.match(tail(body({ ...idle, reviewed: true })), /: `merge`$/);
  assert.match(tail(body({ ...base, state: "waiting", label: "Waiting", goal: "merge" })), /: `hold`$/);
  assert.ok(!body({ ...base, state: "waiting", label: "Waiting for author" }).includes("Take actions"));
  assert.match(tail(body({ ...idle, kind: "issue" })), /`review and plan`, `review and implement`$/);
  assert.ok(!body({ ...idle, state: "merged", label: "Merged", line: "Merged.", headline: "Merged." }).includes("Take actions"));
  assert.ok(statusText(idle, { slug: null, base: null }).body.indexOf("Take actions") < 0);
  const withSlug = statusText(idle, { slug: "bot", base: null });
  assert.ok(withSlug.body.includes("Take actions") && !withSlug.line.includes("Take actions"));
});
