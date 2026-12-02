// What the "AutoCraft CI" check run says: a live tail of the build log while it runs, and at the end the conclusion, a summary
// naming the failed step, the failed step's log tail and annotations for the file:line errors that are cheap to recognise.
import type { CheckAnnotation } from "../github/write.ts";
import type { TaskRecord } from "../data/build/index.ts";
import { OWN_CI_RERUNS } from "../item/contract.ts";
import { LOCKED_REFUSAL } from "../task/lint/index.ts";
import { LOCK_SOURCE_EXIT, SOURCE_REFUSED } from "../worker/node.ts";

export const CI_CHECK_NAME = "AutoCraft CI";
/** What a failing AutoCraft CI check stands for among a head's failing workflow run ids (src/item/facts.ts ciSummary): the run a `rerun-failed` effect reruns there (src/autoci rerunCi). */
export const CI_RERUN_ID = "autocraft-ci";

/** GitHub keeps at most 65,535 characters of a check run's summary and of its text; a margin for the fences. */
export const OUTPUT_MAX = 65_000;
const MAX_ANNOTATIONS = 50;
// Colour codes, raw or in the caret notation some tools print them in.
const ANSI = /(?:\u001b|\^\[)\[[0-9;?]*[A-Za-z]/g;

const fenced = (text: string): string => {
  const body = text.replace(ANSI, "");
  const cut = body.length > OUTPUT_MAX - 20 ? body.slice(-(OUTPUT_MAX - 20)) : body;
  return "```\n" + cut.replace(/```/g, "'''") + "\n```";
};

/** The log text of a check's output: under GitHub's 65,535 characters (counted in UTF-16 code units, as `length` does) with room for multi-byte text. */
export const LOG_TEXT_MAX = 60_000;
/** One step's log as the build stored it (build_task_logs keeps each chunk under its step). */
export type StepLog = { step: string; text: string };

/** A step's output under a heading, its end kept when `room` is short, with the count of the lines left out; null when almost nothing fits. */
function stepBlock(step: string, raw: string, room: number): string | null {
  const body = raw.replace(ANSI, "").replace(/```/g, "'''").replace(/\s+$/, "");
  if (!body) return null;
  const head = `### ${step}\n\n`;
  const fence = "```\n";
  const fixed = head.length + fence.length + "\n```".length;
  if (fixed + body.length <= room) return `${head}${fence}${body}\n\`\`\``;
  const note = (n: number): string => `_${n} earlier lines left out_\n\n`;
  const lines = body.split("\n");
  let size = fixed + note(lines.length).length, kept = 0;
  while (kept < lines.length) {
    const l = lines[lines.length - 1 - kept]!;
    if (size + l.length + 1 > room) break;
    size += l.length + 1;
    kept++;
  }
  if (kept === 0) {
    // One line longer than the room: its end.
    const avail = room - size - 1;
    if (avail < 200) return null;
    return `${head.replace(/\n\n$/, "\n\n")}${note(lines.length)}${fence}${lines[lines.length - 1]!.slice(-avail)}\n\`\`\``;
  }
  if (room - size < 0) return null;
  return `${head}${note(lines.length - kept)}${fence}${lines.slice(lines.length - kept).join("\n")}\n\`\`\``;
}

/**
 * The check's text: the steps' logs up to LOG_TEXT_MAX characters. The failed step comes first with as much room as it needs, the
 * other steps follow, most recent first, in what is left; on success the steps run in order. A step that does not fit keeps its end.
 */
export function logText(steps: StepLog[], failed: string | null): string {
  const withLog = steps.filter((s) => s.text.trim());
  const order = failed === null
    ? [...withLog].reverse()
    : [...withLog.filter((s) => s.step === failed), ...[...withLog].reverse().filter((s) => s.step !== failed)];
  const sep = "\n\n";
  let room = LOG_TEXT_MAX;
  const made = new Map<StepLog, string>();
  for (const s of order) {
    const b = stepBlock(s.step, s.text, room - (made.size ? sep.length : 0));
    if (!b) continue;
    made.set(s, b);
    room -= b.length + (made.size > 1 ? sep.length : 0);
  }
  const shown = failed === null ? withLog.filter((s) => made.has(s)) : order.filter((s) => made.has(s));
  return shown.map((s) => made.get(s)!).join(sep);
}

const secs = (ms: number): string => (ms >= 60_000 ? `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s` : `${Math.round(ms / 1000)} s`);

/** The check's output while the run goes on: which step runs, with the log's tail. */
export function liveOutput(t: Pick<TaskRecord, "state" | "results" | "plan"> | null, tail: string): { title: string; summary: string; text?: string } {
  if (!t || t.state === "queued" || t.state === "claimed") return { title: "Waiting for a build pod", summary: "The run is queued for a build pod." };
  const done = t.results.map((r) => r.step);
  const now = t.plan.find((s) => !done.includes(s.name))?.name ?? null;
  const title = now ? `Running ${now}` : "Running";
  const steps = t.plan.map((s) => `${done.includes(s.name) ? "done" : s.name === now ? "running" : "waiting"}: ${s.name}`).join("\n");
  return { title, summary: `Steps:\n\n${steps.split("\n").map((l) => `- ${l}`).join("\n")}`, ...(tail.trim() ? { text: fenced(tail) } : {}) };
}

export type FinalOutput = { conclusion: "success" | "failure" | "cancelled" | "timed_out"; title: string; summary: string; text?: string; annotations?: CheckAnnotation[] };

/**
 * The check's output at the end of a task: `failedTail` is the failed step's log tail (empty when none failed), `reruns` the run's
 * reruns at its head so far, `logs` each step's log (the check's text; without them the failed tail alone). A step that ran and failed is a `failure`, and so is a fetch that the tree broke (its source check
 * refused a package source, or cargo or pnpm refused a stale lock file) and a later step that timed out or ran out of memory on a
 * run after OWN_CI_RERUNS reruns, so a CI fix reads its log. A build that could not run (a lost pod, no environment, no room
 * before its deadline), a networked fetch that failed otherwise, and an earlier timeout or out-of-memory are `timed_out`, which the
 * pipeline reads as no verdict on the code: it runs the check again (src/item/next.ts check 17), never fixing the code for it.
 */
export function finalOutput(t: Pick<TaskRecord, "state" | "results" | "summary" | "plan">, failedTail: string, reruns = 0, logs: StepLog[] = []): FinalOutput {
  const lines = t.results.map((r) => `- ${r.step}: ${r.oomKilled ? "out of memory" : r.timedOut ? "timed out" : r.exitCode === 0 ? "passed" : `failed (exit code ${r.exitCode ?? "none"})`}, ${secs(r.durationMs)}`);
  const steps = lines.length ? `\n\n${lines.join("\n")}` : "";
  const stepsText = logText(logs, null);
  if (t.state === "done") return { conclusion: "success", title: "All steps passed", summary: `All steps passed.${steps}`, ...(stepsText ? { text: stepsText } : {}) };
  const bad = t.results.find((r) => r.exitCode !== 0 || r.timedOut || r.oomKilled);
  if (!bad) return { conclusion: "timed_out", title: "The build could not run", summary: `The build could not run${t.summary ? `: ${t.summary.slice(0, 500)}` : "."}${steps}` };
  const how = bad.oomKilled ? "ran out of memory" : bad.timedOut ? "timed out" : "failed";
  const annotations = annotationsOf(failedTail);
  const tail = failedTail.replace(ANSI, "");
  const network = t.plan.find((p) => p.name === bad.step)?.network === "fetch"
    && !(bad.exitCode === LOCK_SOURCE_EXIT && tail.includes(`${SOURCE_REFUSED}\t`)) && !LOCKED_REFUSAL.test(tail);
  const unrun = network || ((bad.oomKilled || bad.timedOut) && reruns < OWN_CI_RERUNS);
  return {
    conclusion: unrun ? "timed_out" : "failure", title: `${bad.step} ${how}`, summary: `The ${bad.step} step ${how}.${steps}`,
    ...(logs.some((l) => l.text.trim()) ? { text: logText(logs, bad.step) } : failedTail.trim() ? { text: fenced(failedTail) } : {}), ...(annotations.length ? { annotations } : {}),
  };
}

/** A path as the checked-out tree names it: the pod's checkout directory and file URLs removed; null for a path outside it. */
function repoPath(p: string): string | null {
  const s = p.replace(/^file:\/\//, "").replace(/^\/src\//, "").replace(/^\.\//, "");
  return s && !s.startsWith("/") && !s.includes("..") && !s.includes("node_modules/") ? s : null;
}

/**
 * Annotations for the errors of a failed step's log that name a file and line: TypeScript's `file(line,col): error TSnnnn: …`,
 * the node test runner's `test at file:line:col` followed by its `✖ name` line, and rustc's `error…` followed by ` --> file:line:col`.
 */
export function annotationsOf(log: string): CheckAnnotation[] {
  const lines = log.replace(ANSI, "").split("\n");
  const out: CheckAnnotation[] = [];
  const seen = new Set<string>();
  const add = (path: string | null, line: number, message: string, title?: string): void => {
    if (!path || !Number.isInteger(line) || line < 1 || out.length >= MAX_ANNOTATIONS) return;
    const key = `${path}:${line}:${message}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ path, line, level: "failure", message: message.slice(0, 1000), ...(title ? { title: title.slice(0, 200) } : {}) });
  };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    const tsc = /^\s*([^\s(][^(]*?)\((\d+),\d+\): error (TS\d+): (.*)$/.exec(l);
    if (tsc) { add(repoPath(tsc[1]!), Number(tsc[2]), tsc[4]!, tsc[3]); continue; }
    const at = /^\s*test at (\S+?):(\d+):\d+\s*$/.exec(l);
    if (at) {
      const j = [i + 1, i + 2].find((k) => /^\s*✖ /.test(lines[k] ?? ""));
      const name = j === undefined ? undefined : /^\s*✖ (.+?)(?: \([\d.]+m?s\))?\s*$/.exec(lines[j]!)?.[1];
      if (name) {
        // The failure's message: the lines under the test's name, up to the first blank one.
        const end = lines.findIndex((x, k) => k > j! && !x.trim());
        const why = lines.slice(j! + 1, Math.min(end === -1 ? lines.length : end, j! + 7)).map((x) => x.trim()).join("\n");
        add(repoPath(at[1]!), Number(at[2]), why || name, name);
      }
      continue;
    }
    const rust = /^\s*-->\s+(\S+?):(\d+):\d+\s*$/.exec(l);
    const prev = lines.slice(Math.max(0, i - 3), i).reverse().find((x) => /^error(\[E\d+\])?:/.test(x));
    if (rust && prev) add(repoPath(rust[1]!), Number(rust[2]), prev.replace(/^error(\[E\d+\])?:\s*/, ""), prev.match(/^error(\[E\d+\])?/)?.[0]);
  }
  return out;
}
