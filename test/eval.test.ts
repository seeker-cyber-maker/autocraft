// The hourly self-evaluation: detectors group evidence by a stable cause key and a later run adds to the same group without
// counting what it saw before; filing makes one issue per cause and puts new evidence in one comment a day.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { loadEvalCauses, saveEvalCauses, type EvalCause, type EvalFacts } from "../src/data/eval/index.ts";
import { detect } from "../src/eval/detect.ts";
import { runEvalFiling } from "../src/eval/file.ts";
import type { EvalFinding } from "../src/eval/prompt.ts";
import { runEval, type EvalDeps } from "../src/eval/run.ts";
import { setEvalRepo } from "../src/eval/schedule.ts";
import type { Exec } from "../src/github/git.ts";
import { OPERATOR, world, type World } from "./world-db.ts";
import { putRepos } from "./helpers/repos.ts";

let current: World | null = null;
afterEach(() => current?.close());

const H = 3_600_000;
const NOW = Date.parse("2026-11-27T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

async function queueCall(w: World, id: number, queuedSince: number): Promise<void> {
  await w.db.run(w.db.k.insertInto("remote_calls").values({
    id, step: "fixup", stage: 7, prompt_id: "fixup.patch", prompt_version: "v", tier: "top", effort: "high", asked_model: "opus", bundle: "{}", state: "queued",
    items: JSON.stringify([{ repo: "app", number: 4 }]), repo: "app", since: queuedSince, seen_at: NOW, queued_since: queuedSince, max_attempts: 2, timeout_ms: 1_200_000,
  }));
}

test("a call queued past an idle Task Runner makes one group, and a later run adds only new evidence", async () => {
  const w = current = await (await world()).repo();
  await setEvalRepo(w.db, "app", OPERATOR);
  await w.db.run(w.db.k.insertInto("remote_helpers").values({ token_id: 1, login: "maintainer", readiness: "ready", harness: "claude", models: "{}", reserve: "{}", reported_at: NOW, slots: 2, busy: 0 }));
  await queueCall(w, 41, NOW - 45 * 60_000);

  const asked: string[] = [];
  const deps = (now: number): EvalDeps => ({
    now: () => now, runnerFreshMs: 10 * 60_000, checks: async () => [], checkout: async () => null,
    ask: async (input) => { asked.push(input.key); return { value: { real_defect: false, severity: "low", title: "Intended wait", cause: "A documented wait.", evidence: [], fix: "" }, model: "opus" }; },
  });
  const seen = async () => [...(await loadEvalCauses(w.db)).values()].map((c) => [c.key, c.seen, c.verdict]).sort();

  await runEval(w.db, { repo: "app", by: { operator: OPERATOR } }, () => {}, deps(NOW));
  assert.deepEqual(await seen(), [["queued-call:fixup", 1, "not-defect"]]);

  await queueCall(w, 42, NOW - 10 * 60_000);
  await w.db.run(w.db.k.updateTable("remote_helpers").set({ reported_at: NOW + H }));
  await runEval(w.db, { repo: "app", by: { operator: OPERATOR } }, () => {}, deps(NOW + H));
  assert.deepEqual(await seen(), [["queued-call:fixup", 2, "not-defect"]]);
  assert.deepEqual(asked, ["queued-call:fixup"], "a group that grew within a day is not investigated again");
});

test("a real defect is filed once; new evidence becomes one comment a day on that issue, and private repos stay out of the text", async () => {
  const w = current = await (await world()).repo();
  await setEvalRepo(w.db, "app", OPERATOR);
  await putRepos(w.db, { name: "secretcraft", visibility: "private", default_branch: "main" });
  const finding: EvalFinding = { real_defect: true, severity: "high", title: "Fix-up call waits while a Task Runner idles", cause: "The claim refuses calls that need more time than the login has left.", evidence: [{ where: "src/remote/calls.ts:120", what: "refuses the claim" }], fix: "Refresh the login before refusing." };
  const cause = (seen: number, n: number): EvalCause => ({
    key: "queued-call:fixup", detector: "queued-call-idle-runner", summary: "s", state: "investigated", firstSeen: iso(NOW - 2 * H), lastSeen: iso(NOW), seen,
    evidence: Array.from({ length: n }, (_, i) => ({ id: `call:${100 + i}`, at: iso(NOW - i * 60_000), note: "fixup.patch queued", ref: { repo: i % 2 ? "secretcraft" : "app", number: 4 + i } })),
    investigatedAt: iso(NOW), investigatedSeen: seen, verdict: "defect", failures: 0, finding, model: "claude-opus-5-5", runId: "r", issueNumber: null, filedAt: null, reportedSeen: 0, commentedAt: null, attempts: 0, note: null,
  });
  await saveEvalCauses(w.db, [cause(3, 3)]);

  const gh: { args: string[]; input: string }[] = [];
  const exec: Exec = async (_cmd, args, o) => {
    gh.push({ args, input: String((o as { input?: string } | undefined)?.input ?? "") });
    if (args[0] === "issue" && args[1] === "create") return { code: 0, stdout: "https://github.com/storytold/app/issues/501\n", stderr: "" };
    if (args[0] === "issue" && args[1] === "comment") return { code: 0, stdout: "https://github.com/storytold/app/issues/501#issuecomment-1\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const file = (now: number) => runEvalFiling(w.db, { repo: "app", by: { operator: OPERATOR } }, () => {}, { exec, now: () => new Date(now) });
  const calls = (sub: string) => gh.filter((c) => c.args[0] === "issue" && c.args[1] === sub);

  assert.deepEqual((await file(NOW)).filed, [501]);
  const created = calls("create")[0]!;
  assert.ok(created.args.includes("autocraft-eval"));
  assert.ok(!created.input.includes("secretcraft") && created.input.includes("src/remote/calls.ts:120"));

  await saveEvalCauses(w.db, [{ ...(await loadEvalCauses(w.db)).get("queued-call:fixup")!, seen: 5, evidence: cause(5, 5).evidence }]);
  await file(NOW + H);
  assert.equal(calls("comment").length, 0, "no second post on the issue within a day");
  await file(NOW + 25 * H);
  await file(NOW + 26 * H);
  assert.deepEqual([calls("create").length, calls("comment").length], [1, 1]);
  assert.ok(!calls("comment")[0]!.input.includes("secretcraft"));
});

test("posted text carries no known login (bare, mentioned, in code or a path), home directory, internal or known host, private repo, unknown mention or e-mail address", async () => {
  const w = current = await (await world()).repo();
  await setEvalRepo(w.db, "app", OPERATOR);
  await w.db.run(w.db.k.insertInto("remote_helpers").values({ token_id: 7, login: "dana-k", readiness: "ready", harness: "claude", models: "{}", reserve: "{}", reported_at: NOW, slots: 1, busy: 0 }));
  await w.db.run(w.db.k.insertInto("access").values({ login: "bob-dev", role: "maintainer" }));
  await putRepos(w.db, { name: "secretrepo", visibility: "private", default_branch: "main" });
  const baseUrl = process.env.AUTOCRAFT_BASE_URL;
  process.env.AUTOCRAFT_BASE_URL = "https://dash.example-host.dev";
  const finding: EvalFinding = {
    real_defect: true, severity: "medium", title: "Approval by dana-k never reaches the queue",
    cause: "The answer from dana-k (mentioned as @dana-k, then @someone-else) is read by `src/core/answer.ts`; write to dana@example.org or see http://runner.internal:8080/jobs/9.",
    evidence: [{ where: "src/core/answer.ts:40", what: "drops the answer of dana-k" }],
    fix: "Queue the answer. Seen as `@dana-k` in /home/dana-k/x, /Users/jdoe/y and C:\\Users\\jdoe\\z, users/bob-dev, dana-k/pub, github.com/dana-k/x, k8s.example-host.dev, autocraft-db.craft.svc.cluster.local:5432 and `secretrepo.git`.",
  };
  await saveEvalCauses(w.db, [{
    key: "queued-call:fixup", detector: "queued-call-idle-runner", summary: "s", state: "investigated", firstSeen: iso(NOW - H), lastSeen: iso(NOW), seen: 1,
    evidence: [{ id: "call:3", at: iso(NOW), note: "answered by dana-k", ref: { repo: "app", number: 3 } }],
    investigatedAt: iso(NOW), investigatedSeen: 1, verdict: "defect", failures: 0, finding, model: "claude-opus-5-5", runId: "r", issueNumber: null, filedAt: null, reportedSeen: 0, commentedAt: null, attempts: 0, note: null,
  }]);
  const posted: string[] = [];
  const exec: Exec = async (_cmd, args, o) => {
    if (args[0] === "issue" && args[1] === "create") { posted.push(args.join(" "), String((o as { input?: string } | undefined)?.input ?? "")); return { code: 0, stdout: "https://github.com/storytold/app/issues/9\n", stderr: "" }; }
    return { code: 0, stdout: "", stderr: "" };
  };
  try {
    assert.deepEqual((await runEvalFiling(w.db, { repo: "app", by: { operator: OPERATOR } }, () => {}, { exec, now: () => new Date(NOW) })).filed, [9]);
  } finally {
    if (baseUrl === undefined) delete process.env.AUTOCRAFT_BASE_URL; else process.env.AUTOCRAFT_BASE_URL = baseUrl;
  }
  const text = posted.join("\n");
  for (const gone of ["dana-k", "bob-dev", "jdoe", "someone-else", "@", "dana@example.org", "runner.internal", "example-host", "svc.cluster", "secretrepo"]) assert.ok(!text.includes(gone), `${gone} is posted`);
  assert.ok(text.includes("a Task Runner owner") && text.includes("src/core/answer.ts:40"));
});

test("a build is slow only when it is both long and well over its own repo and step's median", () => {
  const M = 60_000;
  let id = 0;
  // A build of `min` minutes that ended `agoH` hours before NOW.
  const build = (repo: string, step: string, min: number, agoH = 1): EvalFacts["builds"][number] => {
    const end = NOW - agoH * H;
    return { id: ++id, step, repo, number: null, state: "done", queuedAt: iso(end - min * M), claimedAt: iso(end - min * M + M), endedAt: iso(end), steps: [{ step: "test", durationMs: (min - 2) * M }] };
  };
  const builds = [
    // Usual builds of 10 to 16 minutes, the 16-minute one within its median's range; one of 40 minutes.
    build("app", "ci", 10, 30), build("app", "ci", 12, 50), build("app", "ci", 14, 70), build("app", "ci", 16), build("app", "ci", 40),
    // Another step of the same repo is not compared with it: its builds are all long.
    build("app", "car", 40, 30), build("app", "car", 42, 50), build("app", "car", 45),
    // Well over the median but short.
    build("lib", "ci", 2, 30), build("lib", "ci", 2, 50), build("lib", "ci", 2, 70), build("lib", "ci", 9),
    // Too few builds for a median.
    build("tool", "ci", 5, 30), build("tool", "ci", 60),
    // Slow, but it ended before the last 24 hours.
    build("app", "ci", 50, 30),
  ];
  const facts: EvalFacts = { queuedCalls: [], runners: [], liveJobs: [], endedJobs: [], audit: [], merged: [], builds, taskRuns: [], firstCalls: [], podPhases: [] };
  const slow = detect({ facts, checks: [], nowMs: NOW, runnerFreshMs: 0 }).filter((g) => g.detector === "ci-slow").flatMap((g) => g.evidence.map((e) => e.id));
  assert.deepEqual(slow, [`build:${builds[4]!.id}`]);
});
