// The train's car CI on GitHub (src/merge/train/ci.ts): green only on the exact commit with every check ended and passed, the first
// failed job found while its run still goes on, and a car's failing set compared with its base's. GitHub is a fake `gh api`.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { loadCarChecks, loadCars, loadTrain, openBurst, updateCars } from "../src/data/merge/index.ts";
import { savePrHeadFailures, type CheckFailures } from "../src/data/merge/index.ts";
import type { ExecResult } from "../src/github/exec.ts";
import type { Querier } from "../src/mirror.ts";
import { githubCarCi, judgeTip, SILENT_NOTE, type TipFacts } from "../src/merge/train/ci.ts";
import { carLines } from "../src/merge/queue-view.ts";
import { newAgainst } from "../src/mainci/no-new.ts";
import type { TrainDeps } from "../src/merge/train/types.ts";
import { connectDb, type Db } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { tmpdir } from "./world-db.ts";

const NOW = "2026-12-01T10:10:00.000Z";
const sha = (c: string) => c.repeat(40);
type Tip = { runs?: object[]; checks?: object[]; statuses?: object[]; jobs?: Record<number, object[]> };

/** A fake gh: `tips` by commit, the default branch's rules requiring `required`. */
function fakeGh(tips: Record<string, Tip>, required: string[] = []) {
  const ok = (v: unknown): ExecResult => ({ code: 0, stdout: JSON.stringify(v), stderr: "" });
  return async (_cmd: string, args: string[]): Promise<ExecResult> => {
    const path = args[1] ?? "";
    if (path.includes("/rules/branches/")) return ok([{ type: "required_status_checks", parameters: { required_status_checks: required.map((context) => ({ context })) } }]);
    if (path.includes("/protection/")) return { code: 1, stdout: "", stderr: "HTTP 404: Not Found" };
    const runs = /actions\/runs\?head_sha=([0-9a-f]{40})/.exec(path);
    if (runs) return ok({ workflow_runs: (tips[runs[1]!]?.runs ?? []).map((r) => ({ head_sha: runs[1], ...r })) });
    const checks = /commits\/([0-9a-f]{40})\/check-runs/.exec(path);
    if (checks) return ok({ check_runs: tips[checks[1]!]?.checks ?? [] });
    const status = /commits\/([0-9a-f]{40})\/status/.exec(path);
    if (status) return ok({ statuses: tips[status[1]!]?.statuses ?? [] });
    const jobs = /actions\/runs\/(\d+)\/jobs/.exec(path);
    if (jobs) for (const t of Object.values(tips)) { const j = t.jobs?.[Number(jobs[1])]; if (j) return ok({ jobs: j }); }
    return { code: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
  };
}

async function setup(tips: Record<string, Tip>, required: string[] = []): Promise<{ db: Db; deps: TrainDeps }> {
  const db = await connectDb(join(tmpdir("train-ci"), "t.db"));
  await putRepos(db, { name: "app", visibility: "public", default_branch: "main" });
  const deps: TrainDeps = { exec: fakeGh(tips, required), querier: {} as Querier, now: () => new Date(NOW), root: tmpdir("train-ci-git"), mainHead: async () => null };
  return { db, deps };
}

const run = (id: number, status: string, conclusion: string | null) => ({ id, name: "CI", workflow_id: 1, event: "pull_request", status, conclusion, created_at: "2026-12-01T10:00:00Z" });
const check = (name: string, status: string, conclusion: string | null, runId = 1, at: string | null = "2026-12-01T10:05:00Z") =>
  ({ name, status, conclusion, completed_at: status === "completed" ? at : null, details_url: `https://github.com/o/app/actions/runs/${runId}/job/9` });
const job = (name: string, status: string, conclusion: string | null, at: string | null = "2026-12-01T10:05:00Z") => ({ name, status, conclusion, completed_at: status === "completed" ? at : null });

test("a tip is green only when every run and check on that exact commit ended and passed, and every required check reported", async () => {
  const tips: Record<string, Tip> = {
    [sha("a")]: { runs: [run(1, "completed", "success")], checks: [check("test", "completed", "success"), check("lint", "completed", "success")] },
    [sha("b")]: { runs: [run(2, "in_progress", null)], checks: [check("test", "completed", "success", 2), check("lint", "in_progress", null, 2)],
      jobs: { 2: [job("test", "completed", "success"), job("lint", "in_progress", null)] } },
    [sha("c")]: { runs: [run(3, "completed", "failure")], checks: [check("test", "completed", "failure", 3), check("lint", "completed", "success", 3)],
      jobs: { 3: [job("test", "completed", "failure"), job("lint", "completed", "success")] } },
    [sha("d")]: { runs: [run(4, "completed", "success")], checks: [check("test", "completed", "skipped", 4), check("lint", "completed", "success", 4)] },
    [sha("e")]: { runs: [run(5, "completed", "cancelled")], checks: [check("test", "completed", "cancelled", 5), check("lint", "completed", "success", 5)],
      jobs: { 5: [job("test", "completed", "cancelled"), job("lint", "completed", "success")] } },
    [sha("8")]: { runs: [run(6, "completed", "success")], checks: [check("lint", "completed", "success", 6)] },
  };
  const { db, deps } = await setup(tips, ["test"]);
  const ci = githubCarCi(db, deps);
  assert.deepEqual(await ci.tipGreen("app", sha("a")), { green: true }, "everything passed");
  const pending = await ci.tipGreen("app", sha("b"));
  assert.equal(pending.green, false, "a run still going is not green");
  assert.ok(!pending.green && pending.pending, "and it is still pending");
  const failed = await ci.tipGreen("app", sha("c"));
  assert.ok(!failed.green && !failed.pending, "a failed required run is not green and not pending");
  assert.equal((await ci.tipGreen("app", sha("d"))).green, true, "a required check that was skipped passes, as on GitHub");
  const unreported = await ci.tipGreen("app", sha("8"));
  assert.ok(!unreported.green && unreported.pending, "a required check that never reported holds the tip as pending, not failed");
  assert.equal((await ci.tipGreen("app", sha("e"))).green, false, "a cancelled run is not green");
  assert.equal((await ci.tipGreen("app", sha("f"))).green, false, "a commit nothing reported on is not green");
});

test("a car's first failed job is found while its run is still going", async () => {
  const tip = sha("1");
  const { db, deps } = await setup({
    [tip]: { runs: [run(7, "in_progress", null)], checks: [check("build", "completed", "failure", 7, "2026-12-01T10:03:00Z"), check("test", "in_progress", null, 7)],
      jobs: { 7: [job("build", "completed", "failure", "2026-12-01T10:03:00Z"), job("test", "in_progress", null)] } },
  });
  const [car] = await openBurst(db, [{ repo: "app", base: sha("0"), tip, below: null, root: sha("0"), members: [{ number: 5, head: sha("5"), resolved: false }], state: "open" }], NOW, "t");
  const reading = await githubCarCi(db, deps).read(car!);
  assert.equal(reading.state, "failed");
  assert.equal(reading.first?.job, "build");
  assert.equal(reading.runs[0]?.completedAt, null, "the run had not ended");
  const after = (await loadCars(db, [car!.id])).get(car!.id)!;
  assert.equal(after.failedJob, "build", "the car keeps its first failed job");
  assert.equal(after.firstFailedAt, "2026-12-01T10:03:00Z");
});

test("a car's failing set counts only failures its base does not have", async () => {
  const { db, deps } = await setup({});
  const failures = (tests: string[], bad: string | null = null): Record<string, CheckFailures> =>
    ({ "gate / test": { steps: [{ step: "test", keys: tests.map((t) => `test ${t}`), targets: [], crash: false }], tests, summary: null, bad, runId: null } });
  const cars = await openBurst(db, ["1", "2", "3", "4"].map((c, i) => ({ repo: "app", base: sha(String(i)), tip: sha(c), below: null, root: sha("0"), members: [{ number: 10 + i, head: sha("9"), resolved: false }] })), NOW, "t");
  const store = (c: string, keys: Record<string, CheckFailures>) => savePrHeadFailures(db, { repo: "app", headSha: sha(c), state: "read", keys, reason: null, readAt: NOW });
  await store("1", failures(["parser::empty"]));
  await store("2", failures(["parser::empty"]));
  await store("3", failures(["parser::empty", "lexer::eof"]));
  await store("4", failures([], "its log is over the comparison's limit"));
  const ci = githubCarCi(db, deps, { readHead: async () => { throw new Error("stored reads are used"); } });
  const failing = async (i: number) => { const f = await ci.failing(cars[i]!); assert.notEqual(f, "unread"); return f as Exclude<typeof f, "unread">; };
  const base = await failing(0);
  assert.deepEqual(newAgainst(await failing(1), base), [], "the base's own failure is not new");
  assert.deepEqual(newAgainst(await failing(2), base).map((f) => f.id), ["lexer::eof"], "a failure the base does not have is new");
  assert.equal(newAgainst(await failing(3), await failing(3)).length, 1, "a failure that names nothing to compare is always new");
});

test("a failed tip has ended only when nothing on it still goes, waits for approval or is a required check that never reported", () => {
  const at = "2026-12-01T10:05:00Z";
  const facts = (o: Partial<TipFacts>): TipFacts => ({ sha: sha("f"), checks: [], statuses: [], runs: [], jobs: new Map(), ...o });
  const failed = { name: "test", status: "completed", conclusion: "failure", at, runId: null };
  const rules = { optional: new Set<string>(), required: new Set(["test", "build"]) };
  const judge = (o: Partial<TipFacts>) => judgeTip(facts(o), rules, NOW);
  const build = { name: "build", status: "completed", conclusion: "success", at, runId: null };

  const otherApp = judge({ checks: [failed, { ...build, status: "in_progress", conclusion: null }] });
  assert.equal(otherApp.state, "failed", "the first failure fails the tip at once");
  assert.equal(otherApp.ended, false, "another app's check still runs");
  assert.equal(judge({ checks: [failed, build], statuses: [{ context: "deploy", state: "pending", at }] }).ended, false, "a commit status is pending");
  assert.equal(judge({ checks: [failed, build, { ...build, name: "fork", conclusion: "action_required" }] }).ended, false, "a run waits for approval");
  const missing = judge({ checks: [failed] });
  assert.equal(missing.ended, false, "a required check never reported");
  assert.deepEqual(missing.unreported, ["build"]);
  assert.equal(judge({ checks: [failed, build] }).ended, true);
});

test("the line a car waits on follows its checks: the first check that reports replaces the note that none had", async () => {
  const tip = sha("a");
  const tips: Record<string, Tip> = { [tip]: {} };
  const { db, deps } = await setup(tips);
  const [car] = await openBurst(db, [{ repo: "app", base: sha("0"), tip, below: null, root: sha("0"), members: [{ number: 5, head: sha("5"), resolved: false }], state: "open" }], NOW, "t");
  await updateCars(db, "app", [{ id: car!.id, at: NOW, set: { pr: { number: 9, url: "https://github.com/o/app/pull/9" }, prAt: "2026-12-01T10:05:00.000Z", summary: `${SILENT_NOTE} yet; the 30-minute bound ends at 10:35 UTC` } }]);
  const ci = githubCarCi(db, deps);
  const wait = async () => (await carLines(db, await loadTrain(db, "app"), new Date(NOW)))[0]!;
  await ci.read((await loadCars(db, [car!.id])).get(car!.id)!);
  assert.equal((await wait()).wait.kind, "no-report", "nothing has reported yet");

  tips[tip] = { checks: [check("AutoCraft CI", "in_progress", null), check("CodeQL", "completed", "success")], runs: [run(1, "in_progress", null)], jobs: { 1: [job("AutoCraft CI", "in_progress", null)] } };
  await ci.read((await loadCars(db, [car!.id])).get(car!.id)!);
  const line = await wait();
  assert.deepEqual(line.wait, { kind: "checks", pending: ["AutoCraft CI"] });
  assert.equal((await loadCars(db, [car!.id])).get(car!.id)!.summary, null, "the stored note that no check reported is gone");
  assert.deepEqual(line.checks.map((c) => `${c.name}:${c.status}`), ["AutoCraft CI:in_progress", "CodeQL:completed"]);

  const stored = (await loadCarChecks(db, [car!.id])).get(car!.id)!;
  await ci.read((await loadCars(db, [car!.id])).get(car!.id)!);
  assert.deepEqual((await loadCarChecks(db, [car!.id])).get(car!.id), stored, "a read that sees the same checks leaves them as they are");
});
