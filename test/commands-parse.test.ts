import { test } from "node:test";
import assert from "node:assert/strict";
import { dropsWords } from "../src/commands/plan.ts";
import { parse } from "../src/commands/parse.ts";
import type { Parsed } from "../src/commands/parsed.ts";

const words = (p: Parsed): string[] => (p.kind === "commands" ? p.parts.map((x) => x.word) : [p.kind]);
const fixText = (p: Parsed): string | undefined => {
  const fix = p.kind === "commands" ? p.parts.find((x) => x.word === "fix" && "text" in x) : undefined;
  return fix && "text" in fix ? fix.text : undefined;
};

test("everything after a command word's colon is its instructions, as written, whatever command words they hold", () => {
  const list = [
    "- Fold builds into workspaces: drop the separate build pipeline",
    "- Access: one workspaces permission per person, granted by an operator",
    "- Fix the review's remaining findings.",
    "- Merge main first and keep the author's commits.",
  ].join("\n");
  const fixUp = parse(`fix-up:\n${list}`);
  assert.deepEqual(words(fixUp), ["fix-up", "fix"]);
  assert.ok(fixText(fixUp)?.startsWith("- Fold builds into workspaces: drop") && fixText(fixUp)?.includes("findings.\n- Merge main first"), "line breaks and inner colons stay");

  const merged = parse(`fix-up and merge, urgent: rename the helper\nthen merge the two loaders into one`);
  assert.deepEqual(words(merged), ["fix-up", "merge", "fix", "weight"], "the command line before the colon sets the merge and the weight");
  assert.ok(fixText(merged)?.includes("merge the two loaders"));

  const impl = parse("implement:\nstore the setting per document\nclose the dialog after saving");
  assert.deepEqual(words(impl), ["implement", "fix"]);
  assert.ok(fixText(impl)?.includes("\nclose the dialog"));

  // A merge named only inside the instructions approves nothing.
  assert.ok(!words(parse("fix-up: rename the helper, then merge")).includes("merge"));
});

test("only a message that is commands in the registry's words is an exact match; any other words go to the router", () => {
  assert.deepEqual(words(parse("review and merge")), ["review", "merge"]);
  assert.deepEqual(words(parse("fix-up and merge")), ["fix-up", "merge"]);
  assert.deepEqual(words(parse("fix 1 and 3, drop 2, then merge")), ["fix", "fix", "drop", "merge"]);
  assert.deepEqual(words(parse("weight 8")), ["weight"]);
  for (const prose of ["fix the UV seam normals, then merge", "go ahead and merge this one", "The export path is wrong on Windows; fix the separator handling, then merge.", "sure, fix the typo", "do not close this"]) {
    assert.equal(parse(prose).kind, "ambiguous", prose);
  }
  // A model's own recommendation names parts by title words; a person's text never does.
  assert.deepEqual(words(parse("fix the UV seam normals, drop export dialog, then merge", { titles: true })), ["fix", "drop", "merge"]);
});

test("after a command word's colon, a clause that puts the merge off keeps the work from merging, and any other clause about the process runs nothing", () => {
  for (const wait of ["we'll merge it later", "wait for me before merging", "keep it open", "hold the merge until the release", "let me look before it goes in", "I'll review before merge"]) {
    const p = parse(`fix-up: rename the helper, ${wait}`);
    assert.deepEqual(words(p), ["fix-up", "fix", "no-merge"], wait);
    assert.ok(fixText(p)?.includes(wait), `${wait}: the instructions stay as written`);
  }
  assert.deepEqual(words(parse("implement: store it per document, we'll merge it later")), ["implement", "fix", "no-merge"]);
  for (const unclear of ["then merge", "merge once CI is green", "don't wait for me", "ping me when it's done"]) {
    assert.equal(parse(`fix-up: rename the helper, ${unclear}`).kind, "ambiguous", unclear);
  }
  assert.equal(parse("fix-up and merge: rename the helper, keep it open").kind, "ambiguous", "a merge before the colon and a wait after it contradict");
  // Clauses about the code pass, whatever command words they use.
  for (const code of ["merge main first", "merge the two layers", "close the dialog", "merge them into one entry"]) {
    assert.deepEqual(words(parse(`fix-up: rename the helper, ${code}`)), ["fix-up", "fix"], code);
  }
});

test("ask author keeps the person's words for the author, unless they speak about the process", () => {
  const p = parse("ask the author to wire the group editor into the tab bar");
  assert.deepEqual(p.kind === "commands" && p.parts, [{ word: "ask-author", args: "wire the group editor into the tab bar" }]);
  assert.equal(parse("ask the author to rebase, then merge when they push").kind, "ambiguous");
});

test("politeness around a whole command keeps it an exact match; a leading no or a trailing for now only beside a hold", () => {
  for (const hold of ["please stop", "hold please", "hold for now", "no, wait", "stop, thanks", "Please hold for now."]) {
    assert.deepEqual(words(parse(hold)), ["hold"], hold);
  }
  for (const yes of ["yes please", "lgtm, thanks", "go ahead, thanks", "Yes, thank you!"]) assert.equal(parse(yes).kind, "yes", yes);
  for (const merge of ["merge please", "merge, thanks", "please merge", "please merge it", "ship it", "looks good, land it"]) assert.deepEqual(words(parse(merge)), ["merge"], merge);
  for (const not of ["no, merge", "merge for now", "no, yes", "merge this one please", "thanks"]) assert.equal(parse(not).kind, "ambiguous", not);
});

test("work and merge before a colon keep the instructions whole, doubt words and all; a lone merge's colon still hands doubt to the router", () => {
  const text = "Keep read_item as written, but don't change the tests. Make search_items run on the server query if the page allows.";
  for (const [head, work] of [["fix-up and merge", "fix-up"], ["review and merge", "review"], ["implement and merge", "implement"], ["review and implement", "review"]] as const) {
    const p = parse(`${head}: ${text}`);
    assert.equal(p.kind, "commands", head);
    assert.ok(words(p).includes(work) && words(p).includes("fix"), head);
    assert.equal(fixText(p), text, head);
  }
  assert.ok(words(parse(`fix-up and merge: ${text}`)).includes("merge"));
  assert.equal(parse("merge: but don't change the tests").kind, "ambiguous");
  assert.equal(parse("fix-up and merge: actually, cancel that").kind, "ambiguous");
});

test("after a merge's colon, words that doubt or take it back leave the message to the router, and a bare yes or thanks adds nothing", () => {
  for (const back of ["actually, don't — CI is flaky", "hmm, no", "cancel that", "wrong PR sorry", "not this one", "rename `cancel` first, but wait"]) {
    assert.equal(parse(`merge: ${back}`).kind, "ambiguous", back);
  }
  // A branch named after merge's colon may mean update, and an update's take-back is no instruction.
  for (const branch of ["merge: main", "merge: master", "merge: the default branch", "merge: main and rework the builds", "merge main: cancel that"]) {
    assert.equal(parse(branch).kind, "ambiguous", branch);
  }
  for (const empty of ["ok", "thanks", "ok, thanks"]) assert.deepEqual(words(parse(`merge: ${empty}`)), ["merge"], empty);
  // Inline code is the person's words about the code.
  assert.deepEqual(words(parse("fix-up and merge: rename `dont_wait` to `eager`")), ["fix-up", "merge", "fix"]);
});

test("a first sentence that is only an entry command opens its instructions; yes but, and a command on it, stay plain commands", () => {
  const fixUp = parse("Fix-up please. The loader should resume from the last chunk instead of restarting.");
  assert.deepEqual(words(fixUp), ["fix-up", "fix"]);
  assert.equal(fixText(fixUp), "The loader should resume from the last chunk instead of restarting.");
  // The sentence form reads the rest as the colon form does: a merge beside words that doubt it is the router's.
  assert.equal(parse("Merge. Actually wait for Dylan").kind, "ambiguous");
  assert.equal(parse("Sure. Fix the typo").kind, "ambiguous");
  // A review or a plan comes back anyway: asking it to tell the person something is what it reports.
  assert.deepEqual(words(parse("plan: how would we support PDF/A? Tell me which modules change.")), ["plan", "fix"]);
  assert.deepEqual(words(parse("fix-up: rename the helper and tell me when it's done")), ["ambiguous"]);
  const yesBut = parse("yes but drop 3");
  assert.deepEqual(yesBut.kind === "commands" && { words: words(yesBut), yes: yesBut.yes }, { words: ["drop"], yes: true });
  assert.equal(parse("yes but leave the merge to me").kind, "ambiguous");
  assert.deepEqual(words(parse("plan it, then implement it and merge")), ["plan", "implement", "merge"]);
  assert.equal(parse("merge it, then review it").kind, "ambiguous", "work after the merge is no order the workflow runs");
});

test("a plan of work that carries none of a long message's words is never run as the bare command", () => {
  const long = "Keep read_item as written. ".repeat(10);
  const bare = { kind: "skills", skills: [{ skill: "fix-up" }, { skill: "merge" }], weight: null } as never;
  const kept = { kind: "skills", skills: [{ skill: "fix-up", instructions: "Keep read_item as written." }, { skill: "merge" }], weight: null } as never;
  assert.equal(dropsWords(bare, long), true);
  assert.equal(dropsWords(kept, long), false);
  assert.equal(dropsWords(bare, "fix-up and merge please"), false);
});
