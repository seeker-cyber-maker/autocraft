// The gate's push check (design 3.2 step 5): one read-only model call, prompt task.push-check, judges the change against the
// task's scope sentence and passes or names what is outside the scope or blocking. It runs on the Task Runner that runs the
// task's session (the run's runner, which the item core's routing chose), in a call of its own with no tools.
import type { Db } from "../db/index.ts";
import type { GateInput, GateProblem } from "./contract.ts";
import type { PushCheckInput } from "../prompts/tasks.ts";
import { runsOf } from "../data/task/index.ts";
import { loadItems, refKey } from "../data/mirror/index.ts";
import { ensurePrompts } from "../data/prompts/index.ts";
import { claudeArgs, claudeParts, claudePromptOf, withoutTaskBudget } from "../prompts/index.ts";
import { awaitCall, enqueueCall } from "../remote/calls.ts";
import { callLevel } from "../remote/level.ts";
import { tierOfModel } from "../remote/mode.ts";
import { finishCallRun } from "../agents/runs.ts";
import { NoTakerError, WaitLimitError } from "../agents/call.ts";
import { wholeReplyJson } from "../core/reply-json.ts";
import { InfraError } from "../effects/infra.ts";
import { withdrawIfStopped } from "./stop.ts";
import { runLane } from "../runner/core-route.ts";

export const PUSH_CHECK_ID = "task.push-check";
/** The most a push check waits in the call queue for its Task Runner. */
export const PUSH_CHECK_QUEUE_WAIT_MS = 30 * 60_000;
const DETAIL_CHARS = 1000;

/** The push check's input for a gate pass: the scope sentence, the changed files and their diff. */
export function pushCheckInput(g: GateInput, title: string): PushCheckInput {
  return {
    ref: `${g.task.item.repo}#${g.task.item.number}`, kind: g.task.kind, scope: g.scopeSentence, title,
    files: g.diff.map((f) => ({ path: f.path, status: f.status })),
    diff: g.diff.map((f) => f.patch).join(""),
  };
}

/**
 * The problems a push check's reply names: [] for a pass, null when the reply is no answer (not one object, a pass that is not
 * a boolean, or a refusal that names no problem with a known code and a detail).
 */
export function readPushCheck(text: string): GateProblem[] | null {
  const v = wholeReplyJson(text) as { pass?: unknown; problems?: unknown } | null;
  if (!v || typeof v !== "object" || Array.isArray(v) || typeof v.pass !== "boolean") return null;
  if (v.pass) return [];
  const problems = (Array.isArray(v.problems) ? v.problems : []).flatMap((x): GateProblem[] => {
    const o = x as Record<string, unknown> | null;
    if (!o || typeof o !== "object" || (o.code !== "out-of-scope" && o.code !== "blocking")) return [];
    const detail = typeof o.detail === "string" ? o.detail.replace(/\s+/g, " ").trim().slice(0, DETAIL_CHARS) : "";
    if (!detail) return [];
    const path = typeof o.path === "string" && o.path.trim() ? o.path.trim() : undefined;
    const line = path && typeof o.line === "number" && Number.isInteger(o.line) && o.line > 0 ? o.line : undefined;
    return [{ step: "push-check", code: o.code, detail, ...(path && { path }), ...(line && { line }) }];
  });
  return problems.length ? problems : null;
}

/**
 * Step 5. The call goes to the Task Runner of the task's open run, as the session's turns do (src/runner/core-route.ts runLane): in
 * one of that runner's slots, or in the maintainer's own lane for their own `do` task on their own runner. No runner, no taker in time or a failed call is infra (runner or call);
 * a reply that is not the verdict is the call's failure too.
 */
export async function pushCheck(input: GateInput, db: Db): Promise<GateProblem[]> {
  const { task } = input;
  const run = (await runsOf(db, task.id)).find((r) => r.endedAt === null && r.runner !== null);
  const login = run?.runner?.login;
  if (!login) throw new InfraError("runner", `task ${task.id} has no open run on a Task Runner for its push check`);
  await ensurePrompts(db);
  const p = claudePromptOf(PUSH_CHECK_ID);
  const model = p.models[0]!;
  const items = [{ repo: task.item.repo, number: task.item.number }];
  const title = (await loadItems(db, items, "text")).get(refKey(task.item.repo, task.item.number))?.title ?? "";
  const parts = claudeParts(PUSH_CHECK_ID, [pushCheckInput(input, title)], false);
  const tier = tierOfModel(model);
  const own = runLane(task, login) === "own";
  const args = claudeArgs(PUSH_CHECK_ID, model, false, undefined, parts.system);
  let out: Awaited<ReturnType<typeof awaitCall>>, id: number;
  try {
    id = await enqueueCall(db, {
      promptId: PUSH_CHECK_ID, promptVersion: parts.version, tier, effort: p.effort, askedModel: model, items, level: await callLevel(db, items[0]!),
      maxAttempts: p.limits.attempts, forLogin: login, boundSlot: !own,
      bundle: {
        promptId: PUSH_CHECK_ID, promptVersion: parts.version, tier, effort: p.effort, timeoutSeconds: p.limits.timeoutSeconds, maxTurns: null,
        stdin: parts.stdin, system: parts.system, mounts: [], mcpServers: [], keepSession: false,
        hints: { claude: { args: withoutTaskBudget(args) } },
      },
    });
    // A cancel since the try's last check did not see this call: withdrawn here; the try reads its task and stops.
    if (await withdrawIfStopped(db, task.id, id)) throw new InfraError("call", `task ${task.id} ended; its push check call ${id} was withdrawn`);
    out = await awaitCall(db, id, { log: () => {}, maxWaitMs: PUSH_CHECK_QUEUE_WAIT_MS });
  } catch (e) {
    if (e instanceof NoTakerError || e instanceof WaitLimitError) throw new InfraError("runner", (e as Error).message, { cause: e });
    throw e;
  }
  await finishCallRun(db, out);
  if (out.state === "unclaimed") throw new InfraError("runner", `push check call ${id} was not taken by the task's Task Runner`);
  if (out.state === "failed") throw new InfraError("call", `push check call ${id} failed: ${out.error.slice(0, 300)}`);
  const problems = readPushCheck(out.text);
  if (problems === null) throw new InfraError("call", `push check call ${id} replied with no verdict`);
  return problems;
}
