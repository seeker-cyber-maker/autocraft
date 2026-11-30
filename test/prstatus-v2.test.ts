import assert from "node:assert/strict";
import { test } from "node:test";
import type { View } from "../src/item/contract.ts";
import { MARKER, QUEUE_EXACT, statusText } from "../src/prstatus/status.ts";

const base: View = {
  item: { repo: "r", number: 7 }, kind: "pr", state: "waiting", label: "Waiting", line: "Waiting for CI.", headline: "Waiting for CI.", delayed: false, goal: "merge", fullReview: false,
  weight: 5, people: { startedBy: "ann", approvedBy: "ann", heldBy: null, answeredBy: null }, question: null, parts: [], task: null, queue: null, link: null, history: [],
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
});

test("the GitHub comment shows the state's headline, not its whole sentence, and a headline that is only the label once", () => {
  const o = { slug: "bot", base: null };
  const working = statusText({ ...base, state: "working", label: "Working", line: "Implementing the issue (on mira's Task Runner); ends when the run finishes.", headline: "Implementing the issue." }, o).line;
  assert.ok(working.startsWith("**Working.** Implementing the issue."));
  assert.ok(!/Task Runner|ends when/.test(working));
  assert.match(statusText({ ...base, state: "merged", label: "Merged", line: "Merged.", headline: "Merged." }, o).line, /^\*\*Merged\.\*\*\n/);
});

