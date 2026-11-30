// The v2 Items row facts: a page of rows carries them in one read, a question is "asked" only of the inbox's reader, and a quiet row hides labels and the linked item.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { veilRow } from "../src/dash/api/v2/common.ts";
import type { View } from "../src/item/contract.ts";
import { loadRowFacts } from "../src/data/views/core-query.ts";
import { T0, world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => current?.close());

test("row facts carry the item's counts, labels, CI, link and flags, and asksYou is true only for the inbox's reader", async () => {
  const w = (current = await (await world()).repo());
  await w.pr(2);
  await w.issue(1, { title: "Crash" });
  await w.db.prepare("UPDATE items SET labels = '[\"bug\",\"png\"]', ci_state = 'FAILURE', comments_count = 6, reactions_count = 2, closing_issues = '[1]' WHERE number = 2").run();
  await w.db.prepare("INSERT INTO item_state (repo, number, kind, state, updated_at) VALUES ('app', 2, 'pr', 'asking', ?)").run(T0);
  await w.db.prepare("INSERT INTO item_state (repo, number, kind, state, wait_kind, wait_ref, wait_since, wait_detail, updated_at) VALUES ('app', 1, 'issue', 'waiting', 'runner', 'repo:app', ?, '{}', ?)").run(T0, T0);
  await w.db.prepare("INSERT INTO questions (repo, number, kind, text, recommendation, cause, asked_at, inbox, state) VALUES ('app', 2, 'decision', 'Merge?', '[]', '{}', ?, '[\"eve\"]', 'open')").run(T0);
  const items = [{ repo: "app", number: 1 }, { repo: "app", number: 2 }];
  const eve = (await loadRowFacts(w.db, items, { login: "eve", staff: true })).get("app#2")!;
  assert.deepEqual([eve.labels, eve.ci, eve.comments, eve.reactions, eve.linked, eve.asksYou], [["bug", "png"], "red", 6, 2, 1, true]);
  const other = await loadRowFacts(w.db, items, { login: "sam", staff: false });
  assert.equal(other.get("app#2")!.asksYou, false);
  assert.equal(other.get("app#1")!.waitsForRunner, true);
  assert.equal(other.get("app#2")!.waitsForRunner, false);
  // A quiet row for a reader without internals says nothing beyond its key, kind and label.
  const v = { item: items[1]!, kind: "pr", label: "Needs answer", line: "Needs answer: Merge?", waitsOn: [{ repo: "lib", number: 3 }] } as unknown as View;
  const quiet = veilRow({ staff: false, hidden: [], quiet: new Set(["app#2"]), sees: () => true }, { v, card: undefined, facts: eve });
  assert.deepEqual([quiet.labels, quiet.linked, quiet.comments, quiet.line, quiet.label], [[], null, 0, "Needs answer", "Needs answer"]);
  assert.ok(!("waitsOn" in quiet), "a field the allow-list does not name stays out");
});
