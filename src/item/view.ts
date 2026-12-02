// view(item): everything a surface shows (design 8.3). Status comment, Discord, MCP get_item and the dashboard render it. T1.9.
import type { Db } from "../db/index.ts";
import type { EventLine, ItemKey, ItemRow, Question, View, ViewLabel } from "./contract.ts";
import { itemId, proposalOf } from "./contract.ts";
import type { Task } from "../task/contract.ts";
import { ciMedianMsOf, fullReviewedAtHead, issueOfPr, loadItemRow, loadItemRows, openQuestion, eventLines } from "../data/item/index.ts";
import { liveTasks, planTasksOf, runsOf } from "../data/task/index.ts";
import { currentPlan, planRevisions } from "../task/plan.ts";
import { liveBoundCalls, loadWorkspaces } from "../data/build/index.ts";
import { loadQueue } from "../data/runners/index.ts";
import { queueViewIn } from "../remote/queue-view.ts";
import { loadView } from "../remote/view.ts";
import { t } from "../i18n/index.ts";
import { queueOf, type MergeQueue } from "../merge/adapter.ts";
import { commandsText, delayed, headline, stateSaid } from "./line.ts";

/** The task a row shows: a running one first, the pushing one before read-only ones, else the oldest queued. */
function shownTask(tasks: Task[]): Task | null {
  const rank = (t: Task) => (t.state === "running" ? 0 : 2) + (t.pushes ? 0 : 1);
  return [...tasks].sort((a, b) => rank(a) - rank(b) || a.id - b.id)[0] ?? null;
}

async function runnerOf(db: Db, task: Task | null): Promise<string | null> {
  if (!task || task.state !== "running") return null;
  const runs = await runsOf(db, task.id);
  return runs.find((r) => r.endedAt === null)?.runner?.login ?? null;
}

/** The queued call a running task's run waits on: a call bound to its run's workspace (its turn, or a review's pass) that no Task Runner took yet. */
type HeldCall = { callId: number; runner: string | null };

async function heldCallOf(db: Db, task: Task | null): Promise<HeldCall | null> {
  if (!task || task.state !== "running") return null;
  const run = (await runsOf(db, task.id)).find((r) => r.endedAt === null);
  if (!run?.workspaceId) return null;
  const ws = (await loadWorkspaces(db, { ids: [Number(run.workspaceId)] })).get(Number(run.workspaceId));
  const live = ws ? (await liveBoundCalls(db, [ws])).get(ws.id) ?? [] : [];
  const queued = live.find((c) => c.state === "queued");
  if (!queued) return null;
  return { callId: queued.id, runner: run.runner?.login ?? null };
}

/**
 * Why each held call waits (a claimed task whose turn waits in the model queue, as for a runner's login renewal), by item id: the
 * model queue's own reason (queue-view.ts whyWaiting), from one reading of the runners and the queue for all of them. A place in
 * the line ("Next in line", "N calls ahead") reads as waiting in the model queue: the line is the status comment's too, which
 * would be edited on GitHub at every move of the queue.
 */
async function heldWhy(db: Db, held: ReadonlyMap<string, { item: ItemKey; call: HeldCall }>): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!held.size) return out;
  const nowMs = Date.now();
  const [v, queue] = await db.together(() => Promise.all([loadView(db, nowMs), loadQueue(db, nowMs)]));
  const about = new Set([...held.values()].map((h) => `${h.item.repo}#${h.item.number}`));
  const calls = new Map(queueViewIn(v, queue, true, { about }).calls.map((c) => [c.id, c.why]));
  for (const [id, { call }] of held) {
    const why = calls.get(call.callId);
    out.set(id, why?.code === "behind" ? t("Waiting in the model queue")
      : why?.text ?? (call.runner ? t("Waiting for {login}'s Task Runner to take the call", { login: call.runner }) : t("Waiting for a Task Runner to take the call")));
  }
  return out;
}

/** Options of a views() read. `history: false`: the views leave out the item's event history (and who answered last), which its readers do not show. */
export type ViewOptions = { ciMedianMs?: number | null; now?: string; history?: boolean };

async function queueFor(db: Db, row: ItemRow, queues: ReadonlyMap<string, MergeQueue>): Promise<View["queue"]> {
  if (!row.mergeQueued) return null;
  const queue = queues.get(row.item.repo) ?? await queueOf(db, row.item.repo);
  const at = queue.entries.findIndex((e) => itemId(e.item) === itemId(row.item));
  if (at < 0) return null;
  const d = row.wait?.kind === "ci" ? row.wait.detail : null;
  return { place: at + 1, of: queue.entries.length, batch: d?.batch ?? null, ...(d?.car ? { car: d.car } : {}) };
}

/** One item's view inputs; `held`: its running task's queued call, whose reason heldWhy reads for the whole batch. */
async function gather(db: Db, row: ItemRow, o: ViewOptions, queues: ReadonlyMap<string, MergeQueue>): Promise<{ input: Omit<Parameters<typeof viewOf>[0], "held">; held: HeldCall | null }> {
  const [question, tasks, history, queue, planned] = await Promise.all([
    openQuestion(db, row.item), liveTasks(db, row.item), o.history === false ? [] : eventLines(db, row.item), queueFor(db, row, queues),
    row.kind === "issue" ? planTasksOf(db, row.item) : Promise.resolve([] as Task[]),
  ]);
  const task = shownTask(tasks);
  const ciMedianMs = o.ciMedianMs !== undefined ? o.ciMedianMs : row.state === "waiting" && row.wait?.kind === "ci" ? await ciMedianMsOf(db, row.item.repo) : null;
  return {
    input: {
      row,
      question,
      task,
      runner: await runnerOf(db, task),
      queue,
      link: row.kind === "issue" ? (row.prNumber !== null ? { repo: row.item.repo, number: row.prNumber } : null) : await issueOfPr(db, row.item),
      history,
      planTasks: planned,
      now: o.now ?? new Date().toISOString(),
      ciMedianMs,
      reviewed: row.kind === "pr" && row.state === "idle" && row.goal === null ? await fullReviewedAtHead(db, row.item) : false,
    },
    held: await heldCallOf(db, task),
  };
}

export async function view(db: Db, item: ItemKey, o: ViewOptions = {}): Promise<View | null> {
  const row = await loadItemRow(db, item);
  return row ? ((await views(db, [item], o, new Map([[itemId(item), row]]))).get(itemId(item)) ?? null) : null;
}

/** Items whose view inputs one `together` scope gathers. */
const VIEW_CHUNK = 100;

export async function views(db: Db, items: ItemKey[], o: ViewOptions = {}, loaded?: Map<string, ItemRow>): Promise<Map<string, View>> {
  const rows = loaded ?? await loadItemRows(db, items);
  const got = new Map<string, Awaited<ReturnType<typeof gather>>>();
  // Each repo's merge queue is read once for all its queued items, not once per item.
  const queues = new Map<string, MergeQueue>();
  for (const repo of new Set([...rows.values()].filter((r) => r.mergeQueued).map((r) => r.item.repo))) queues.set(repo, await queueOf(db, repo));
  // A chunk's items gather side by side in one `together` scope: each read of gather is one fused round trip for the chunk.
  const list = [...rows];
  for (let i = 0; i < list.length; i += VIEW_CHUNK) {
    const part = list.slice(i, i + VIEW_CHUNK);
    const gathered = await db.together(() => Promise.all(part.map(([, row]) => gather(db, row, o, queues))));
    part.forEach(([id], j) => got.set(id, gathered[j]!));
  }
  const held = new Map<string, { item: ItemKey; call: HeldCall }>();
  for (const [id, g] of got) if (g.held) held.set(id, { item: g.input.row.item, call: g.held });
  const why = await heldWhy(db, held);
  const out = new Map<string, View>();
  for (const [id, g] of got) out.set(id, viewOf({ ...g.input, held: why.get(id) ?? null }));
  return out;
}

/** The view from loaded rows. Pure. */
/** `planTasks`: an issue's plan tasks and issue reviews with a result (planTasksOf), for its plan. */
export function viewOf(o: { row: ItemRow; question: Question | null; task: Task | null; runner: string | null; held?: string | null; queue: View["queue"]; link: View["link"]; history: EventLine[]; planTasks?: Task[]; now: string; ciMedianMs: number | null; reviewed?: boolean }): View {
  const { row, question, task } = o;
  const history = [...o.history].sort((a, b) => a.id - b.id);
  const answered = [...history].reverse().find((h) => h.kind === "answer");
  const yes = question?.recommendation ?? [];
  const said = stateSaid(row, { question, task, runner: o.runner, held: o.held ?? null });
  const last = planRevisions(o.planTasks ?? []).at(-1) ?? null;
  const current = currentPlan(o.planTasks ?? []);
  const open = row.state !== "merged" && row.state !== "closed";
  return {
    item: row.item,
    kind: row.kind,
    state: row.state,
    label: labelOf(row),
    line: said.line,
    headline: headline(said),
    delayed: row.state === "waiting" && row.wait ? delayed(row.wait, o.now, o.ciMedianMs) : false,
    goal: row.goal,
    fullReview: row.fullReview,
    weight: row.weight,
    reviewed: o.reviewed ?? false,
    people: {
      startedBy: row.started?.login ?? null,
      approvedBy: row.approved?.login ?? null,
      heldBy: row.parked?.kind === "hold" ? row.parked.by : null,
      answeredBy: answered?.actor ?? null,
    },
    question: question ? {
      id: question.id, kind: question.kind, text: question.text, yesRuns: yes, yesLine: commandsText(yes), options: question.options,
      ...(proposalOf(question) && proposalOf(question)!.via !== "github" ? { offGithub: true as const } : {}),
    } : null,
    parts: row.parts,
    task: task ? { id: task.id, kind: task.kind, scope: task.scope, runner: o.runner, since: task.createdAt } : null,
    queue: o.queue,
    link: o.link,
    plan: last ? { rev: last.rev, head: last.head, plan: last.plan, current: current?.taskId === last.taskId } : null,
    planned: row.kind === "issue" && open && row.goal !== null && current !== null && row.prNumber === null,
    history: history.map((h) => ({ at: h.at, kind: h.kind, actor: h.actor, line: h.line })),
  };
}

export function labelOf(row: ItemRow): ViewLabel {
  switch (row.state) {
    case "idle": return row.goal === null ? "Not started" : "Waiting";
    case "working": return "Working";
    case "waiting": return row.wait?.kind === "author" ? "Waiting for author" : "Waiting";
    case "asking": return "Needs answer";
    case "parked": return row.parked?.kind === "backlog" ? "Backlog" : "On hold";
    case "merged": return "Merged";
    case "closed": return "Closed";
  }
}
