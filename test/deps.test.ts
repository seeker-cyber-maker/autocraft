// The Cargo dependency reader: a root Cargo.toml and Cargo.lock become pins on GitHub repos, with how each is pinned and the
// commit the lockfile resolved, across dependency tables, [workspace.dependencies], crate tables and [patch].
import assert from "node:assert/strict";
import { test } from "node:test";
import { readDeps, trackedPins, type DepPin } from "../src/deps/reader.ts";
import type { Task } from "../src/task/contract.ts";
import { implementPrompt } from "../src/task/kinds/implement.ts";
import { upstreamNote } from "../src/task/kinds/prompt-text.ts";
import { parseUpstreamLog, UPSTREAM_DIR, upstreamSpec, type UpstreamClones } from "../src/task/upstreams.ts";

const MANIFEST = `
[workspace]
members = ["crates/*"]

[workspace.dependencies]
lib-core = { git = "https://github.com/Acme/lib", rev = "1111111111111111111111111111111111111111" } # pinned
serde = "1"

[dependencies]
lib-ui = { git = "https://github.com/acme/lib.git", branch = "feature/ui", features = ["a"] }

[target.'cfg(unix)'.dev-dependencies]
probe = { git = "https://github.com/other/probe", tag = "v2" }

[dependencies.lib-io]
git = "https://github.com/acme/lib"
rev = "1111111111111111111111111111111111111111"

[patch."https://github.com/acme/lib"]
lib-core = { git = "https://github.com/acme/lib", branch = "fix" }

[patch.crates-io.zlib]
git = "https://gitlab.com/acme/zlib"
`;

const LOCK = `
[[package]]
name = "lib-core"
version = "0.1.0"
source = "git+https://github.com/acme/lib?branch=fix#2222222222222222222222222222222222222222"

[[package]]
name = "lib-io"
version = "0.1.0"
source = "git+https://github.com/acme/lib?rev=1111111111111111111111111111111111111111#1111111111111111111111111111111111111111"

[[package]]
name = "lib-ui"
version = "0.1.0"
source = "git+https://github.com/acme/lib?branch=feature%2Fui#3333333333333333333333333333333333333333"

[[package]]
name = "member-only"
version = "0.1.0"
source = "git+https://github.com/acme/tools#4444444444444444444444444444444444444444"

[[package]]
name = "serde"
version = "1.0.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
`;

test("a Cargo manifest and lockfile become pins per repo, with how each is pinned and its locked commit", () => {
  const r = readDeps(new Map([["Cargo.toml", MANIFEST], ["Cargo.lock", LOCK]]));
  assert.deepEqual(r.ecosystems, ["cargo"]);
  const on = (repo: string, how: string, ref: string | null) => r.pins.find((p) => p.repo === repo && p.how === how && p.ref === ref);

  const rev = on("acme/lib", "rev", "1111111111111111111111111111111111111111");
  assert.ok(rev, "a workspace dependency and a crate table that pin one rev are one pin");
  assert.deepEqual(rev.crates, ["lib-core", "lib-io"]);
  assert.equal(rev.commit, "1111111111111111111111111111111111111111");

  const patch = on("acme/lib", "branch", "fix");
  assert.ok(patch?.patch, "a [patch] entry is a pin of its own, marked as a patch");
  assert.equal(patch.commit, "2222222222222222222222222222222222222222", "the lockfile's commit of the patched source");

  assert.equal(on("acme/lib", "branch", "feature/ui")?.commit, "3333333333333333333333333333333333333333", "a branch pin carries the commit the lockfile resolved");
  assert.ok(on("other/probe", "tag", "v2"), "a target-specific dev dependency counts");
  assert.equal(on("acme/tools", "default", null)?.commit, "4444444444444444444444444444444444444444", "a git package only a member's manifest names comes from the lockfile");
  assert.ok(!r.pins.some((p) => p.repo.includes("zlib") || p.repo.includes("crates.io")), "only GitHub git sources count");

  const tracked = trackedPins(r.pins, ["lib", "app"], (n) => `acme/${n}`);
  assert.deepEqual([...tracked.keys()], ["lib"], "only pins on tracked repos are kept, by tracked name");
  assert.equal(tracked.get("lib")!.length, 3);

  assert.deepEqual(readDeps(new Map([["package.json", "{}"]])), { ecosystems: [], pins: [] }, "a repo without Cargo files has no pins");
});

test("a PR that pins a commit or branch of an open upstream PR, or says it depends on one, waits on it on both sides", async () => {
  const { connectDb } = await import("./helpers/raw-db.ts");
  const { computeLinks, bodyRefs } = await import("../src/deps/links.ts");
  const { loadLinks, savePrDeps } = await import("../src/data/deps/index.ts");
  const db = await connectDb(":memory:");
  const UP = "b".repeat(40), OLD = "c".repeat(40);
  await db.script(`INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1), ('lib', 1);
    INSERT INTO repos (name, owner, visibility, default_branch) VALUES ('app', 'acme', 'public', 'main'), ('lib', 'acme', 'public', 'main');
    INSERT INTO repo_deps (repo, upstream, sha, pins, read_at) VALUES ('app', 'lib', 'm1', '[]', '2026-11-30T00:00:00Z');
    INSERT INTO items (repo, number, kind, state, head_oid, head_ref, head_repo, body) VALUES
      ('app', 5, 'pr', 'OPEN', '${"a".repeat(40)}', 'use-lib', 'acme/app', 'Bumps the lib.'),
      ('app', 6, 'pr', 'OPEN', '${"d".repeat(40)}', 'other', 'acme/app', 'Needs acme/lib#13 and lib#14 first.'),
      ('lib', 12, 'pr', 'OPEN', '${UP}', 'feature', 'acme/lib', ''),
      ('lib', 13, 'pr', 'OPEN', '${"e".repeat(40)}', 'fix', 'acme/lib', ''),
      ('lib', 19, 'pr', 'OPEN', '${"8".repeat(40)}', 'retargeted', 'acme/lib', ''),
      ('lib', 20, 'pr', 'OPEN', '${"f".repeat(40)}', 'later', 'acme/lib', '');
    INSERT INTO pr_commits (repo, number, oid, committed_at, seen_at) VALUES ('lib', 20, '${OLD}', '2026-11-29T00:00:00Z', '2026-11-29T00:00:00Z'),
      ('lib', 19, '${OLD}', '2026-11-27T00:00:00Z', NULL), ('lib', 13, '${OLD}', '2026-11-28T00:00:00Z', '2026-11-28T00:00:00Z'), ('lib', 13, '${"7".repeat(40)}', '2026-11-29T00:00:00Z', '2026-11-29T00:00:00Z');
    INSERT INTO merge_batches (repo, branch, base_sha, commit_sha, state, pr_number, created_at, updated_at) VALUES ('lib', 'integration-lib-1', 'x', 'y', 'open', 21, '2026-11-29T00:00:00Z', '2026-11-29T00:00:00Z');
    INSERT INTO items (repo, number, kind, state, head_oid, head_ref, head_repo, body) VALUES ('lib', 21, 'pr', 'OPEN', '${OLD}', 'integration-lib-1', 'acme/lib', '');`);
  const manifest = (rev: string) => `[dependencies]\nlib-core = { git = "https://github.com/acme/lib", rev = "${rev}" }\nlib-ui = { git = "https://github.com/acme/lib", branch = "fix" }\n`;
  const lock = `[[package]]\nname = "lib-ui"\nversion = "0.1.0"\nsource = "git+https://github.com/acme/lib?branch=fix#${"e".repeat(40)}"\n`;
  const read = async (number: number, head: string, toml: string, locked = true) => {
    const r = readDeps(new Map([["Cargo.toml", toml], ...(locked ? [["Cargo.lock", lock] as [string, string]] : [])]));
    await savePrDeps(db, { repo: "app", number }, { head, ecosystems: r.ecosystems, pins: r.pins, readAt: "t" });
  };
  const at = "2026-11-30T10:00:00Z";

  await read(5, "a".repeat(40), manifest(UP));
  const changed = await computeLinks(db, { repo: "app", number: 5 }, at);
  assert.deepEqual(changed.map((k) => `${k.repo}#${k.number}`).sort(), ["lib#12", "lib#13"], "a rev at an open PR's head and a branch of an open PR in the repo itself at its locked head");
  assert.deepEqual(await computeLinks(db, { repo: "app", number: 5 }, at), [], "the same head and text find the same links");

  // The head moves to one that pins an older commit of another open PR: the old head's links stay until the new head is read.
  await db.script(`UPDATE items SET head_oid = '${"9".repeat(40)}' WHERE repo = 'app' AND number = 5`);
  assert.deepEqual(await computeLinks(db, { repo: "app", number: 5 }, at), [], "a head not read yet keeps the pins it had");
  await read(5, "9".repeat(40), `[dependencies]\nlib-core = { git = "https://github.com/acme/lib", rev = "${OLD}" }\n`, false);
  await computeLinks(db, { repo: "app", number: 5 }, at);
  const after = await loadLinks(db, [{ repo: "app", number: 5 }, { repo: "lib", number: 20 }, { repo: "lib", number: 12 }]);
  assert.deepEqual(after.from.get("app#5")?.map((l) => `${l.on.repo}#${l.on.number}:${l.source}:${l.pin}`), [`lib#20:manifest:${OLD}`],
    "the PR that holds the commit at its latest read, not one whose force-push left it behind, one whose rows were never re-read, nor a merge-batch PR");
  assert.equal(after.to.get("lib#20")?.length, 1, "the upstream PR sees what waits on it");
  assert.equal(after.to.get("lib#12"), undefined, "a link the new head no longer has is gone");

  assert.deepEqual(bodyRefs("Needs acme/lib#13 and lib#14 first.\nFixes #3", "app", ["app", "lib"]).map((k) => k.number), [13, 14]);
  await db.script(`INSERT INTO items (repo, number, kind, state) VALUES ('lib', 14, 'pr', 'OPEN')`);
  await computeLinks(db, { repo: "app", number: 6 }, at);
  const body = (await loadLinks(db, [{ repo: "app", number: 6 }])).from.get("app#6")?.map((l) => `${l.on.number}:${l.source}`).sort();
  assert.deepEqual(body, ["13:body", "14:body"], "the text's references count without a manifest read");
});

test("a pin's link moves off a closed PR to one holding the same commit, ignore drops it at its head, and a PR adding the first pin is due", async () => {
  const { connectDb } = await import("./helpers/raw-db.ts");
  const { computeLinks, headsDue } = await import("../src/deps/links.ts");
  const { failPrDeps, linkIgnored, loadLinks, savePrDeps } = await import("../src/data/deps/index.ts");
  const { depsReadState, DEPS_GIVE_UP_FAILS } = await import("../src/deps/policy.ts");
  const { ensureItemRow, loadItemRow, writeItemRow } = await import("../src/data/item/index.ts");
  const db = await connectDb(":memory:");
  const PIN = "b".repeat(40), H = "a".repeat(40);
  await db.script(`INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1), ('lib', 1), ('tool', 1);
    INSERT INTO repos (name, owner, visibility, default_branch) VALUES ('app', 'acme', 'public', 'main'), ('lib', 'acme', 'public', 'main'), ('tool', 'acme', 'public', 'main');
    INSERT INTO repo_deps (repo, upstream, sha, pins, read_at) VALUES ('app', 'lib', 'm1', '[]', 't');
    INSERT INTO items (repo, number, kind, state, head_oid, head_ref, head_repo, body) VALUES
      ('app', 5, 'pr', 'OPEN', '${H}', 'use-lib', 'acme/app', ''), ('app', 7, 'pr', 'OPEN', '${H}', 'idle', 'acme/app', ''), ('tool', 3, 'pr', 'OPEN', '${H}', 'first-pin', 'acme/tool', ''),
      ('lib', 12, 'pr', 'OPEN', '${PIN}', 'feature', 'acme/lib', ''), ('lib', 15, 'pr', 'OPEN', '${"c".repeat(40)}', 'next', 'acme/lib', '');
    INSERT INTO pr_commits (repo, number, oid, committed_at, seen_at) VALUES ('lib', 15, '${PIN}', 't', 't');
    INSERT INTO pr_files (repo, number, head, path, additions, deletions, change_type) VALUES ('tool', 3, '${H}', 'Cargo.toml', 1, 0, 'MODIFIED');`);
  for (const [repo, number] of [["app", 5], ["tool", 3]] as const) {
    const item = { repo, number };
    await ensureItemRow(db, item, "pr", "t");
    const r = (await loadItemRow(db, item))!;
    await writeItemRow(db, { ...r, state: "working", goal: "merge", started: { login: "mira", at: "t", via: "github" } }, r.version);
  }
  const nowMs = Date.parse("2026-11-30T10:00:00Z");
  const due = async () => (await headsDue(db, nowMs)).map((x) => `${x.item.repo}#${x.item.number}`);
  assert.deepEqual(await due(), ["app#5", "tool#3"], "a PR with a goal in a repo that depends on a tracked one, and one changing Cargo.toml in a repo that does not; not a PR nobody started");

  const pins = readDeps(new Map([["Cargo.toml", `[dependencies]\nlib-core = { git = "https://github.com/acme/lib", rev = "${PIN}" }\n`]])).pins;
  const app5 = { repo: "app", number: 5 };
  await savePrDeps(db, app5, { head: H, ecosystems: ["cargo"], pins, readAt: "t" });
  const on = async () => (await loadLinks(db, [app5])).from.get("app#5")?.map((l) => `${l.on.repo}#${l.on.number}`) ?? [];
  await computeLinks(db, app5, "t");
  assert.deepEqual(await on(), ["lib#12"], "the PR whose head is the pin");
  await db.script(`UPDATE items SET state = 'CLOSED' WHERE repo = 'lib' AND number = 12`);
  await computeLinks(db, app5, "t");
  assert.deepEqual(await on(), ["lib#15"], "a closed PR gives way to an open one that holds the pin");

  const link = (await loadLinks(db, [app5])).from.get("app#5")![0]!;
  assert.ok(linkIgnored([{ item: { repo: "lib", number: 15 }, head: H }], link), "ignore drops the pin's link while it was read at the head the person saw");
  assert.ok(!linkIgnored([{ item: { repo: "lib", number: 15 }, head: "9".repeat(40) }], link), "a pin read at another head waits again");
  assert.ok(linkIgnored([{ item: { repo: "lib", number: 15 }, head: "9".repeat(40) }], { ...link, source: "body", head: null }), "a text link stays ignored for good");
  // The PR moved on to a head whose read has not come (or gave up): the ignore names the head the pin was read at.
  const { applyCommands } = await import("../src/commands/apply.ts");
  const row5 = (await loadItemRow(db, app5))!;
  const said = applyCommands(row5, [{ word: "ignore", target: "lib#15" }], { login: "mira", at: "t", via: "github" },
    { question: null, head: "9".repeat(40), live: { pushing: null, readOnly: [] }, linked: [{ item: { repo: "lib", number: 15 }, head: H }] });
  assert.ok(linkIgnored(said.row.ignored, link), "an ignore said at a newer head drops the pin read at the older one");

  const tool3 = { repo: "tool", number: 3 };
  for (let n = 1; n <= DEPS_GIVE_UP_FAILS; n++) {
    assert.ok((await due()).includes("tool#3"), `read ${n} is due`);
    const f = await failPrDeps(db, tool3, H, "GitHub did not answer", new Date(nowMs - 3_600_000 + n).toISOString());
    assert.equal(f.count, n);
  }
  const { loadPrDeps } = await import("../src/data/deps/index.ts");
  assert.equal(depsReadState((await loadPrDeps(db, [tool3])).get("tool#3"), H, nowMs), "gave-up", "past the retry series the PR goes on without its pins");
});

test("an implementation's message names each upstream's clone, pin and history, with repin steps, from what the clone pod reported", () => {
  const PIN = "1".repeat(40), HEAD = "2".repeat(40), GONE = "3".repeat(40);
  const pins: DepPin[] = [
    { repo: "acme/lib", how: "rev", ref: PIN, commit: PIN, crates: ["lib-core"], patch: false },
    { repo: "acme/lib", how: "rev", ref: GONE, commit: GONE, crates: ["lib-io"], patch: false },
  ];
  const spec = upstreamSpec("lib", "acme/lib", "main", pins)!;
  assert.equal(upstreamSpec("lib", "acme/lib", "--upload-pack=x", pins), null, "a branch git would read as an option never reaches the script");
  const found = parseUpstreamLog(`noise\nUPSTREAM lib ${HEAD} ${GONE}\n`, [spec]).get("lib")!;
  const clones: UpstreamClones = {
    problem: null,
    upstreams: [
      { repo: "lib", slug: "acme/lib", dir: `${UPSTREAM_DIR}/lib`, branch: "main", pins, skipped: null, ...found },
      { repo: "secret", slug: "acme/secret", dir: `${UPSTREAM_DIR}/secret`, branch: "main", pins: [], head: null, missing: [], skipped: "it is not a public repository" },
      { repo: "broken", slug: "acme/broken", dir: `${UPSTREAM_DIR}/broken`, branch: "main", pins: [], head: null, missing: [], skipped: null },
    ],
  };
  const note = upstreamNote(clones)!;
  assert.ok(note.includes(`git -C ${UPSTREAM_DIR}/lib log ${PIN}..origin/main`), "the history since a pin the clone holds");
  assert.ok(note.includes(`Pinned commits not in the clone: ${GONE}`), "a pin the pod could not fetch is named");
  assert.ok(note.includes("acme/secret") && note.includes("Not cloned"), "an upstream that is not cloned is named with why");

  const task = { id: 1, item: { repo: "app", number: 7 }, kind: "implement", scope: null, pushes: true, instruction: null, trigger: {}, headAtStart: HEAD } as unknown as Task;
  const input = { task, item: { title: "Crash on load", body: "", comments: [] }, diff: null, ciLogs: [], instruction: "", parts: [], ownerStatements: [], earlier: null, context: null };
  const withUp = implementPrompt({ ...input, upstreams: clones });
  assert.ok(withUp.includes("https://github.com/acme/lib") && withUp.includes("rebuild Cargo.lock"), "the repin steps of the cloned upstream");
  assert.ok(!withUp.includes("https://github.com/acme/secret"), "no repin steps for an upstream with no clone");
  assert.ok(!withUp.includes("https://github.com/acme/broken"), "no repin steps for an upstream whose clone failed");
  assert.ok(!implementPrompt(input).includes("rebuild Cargo.lock"), "a repo without upstreams gets no repin steps");
});
