// Mock of the new core's dashboard API: a few items in different states, and a request call that answers with a confirmation line.
import type { Api } from "../client";
import { mockRole } from "./mockApi";
import { parseItemQuery, PRESETS } from "../../../../src/core/item-query.ts";
import type { HomeResponse, ItemEntry, ItemEventsResponse, ItemResponse, ItemsResponse, ItemsRow, QuestionShape, RequestResult, RowFacts, ViewLabel } from "../v2";

const wait = <T,>(v: T, ms = 60) => new Promise<T>((r) => setTimeout(() => r(structuredClone(v)), ms));
const LABELS: ViewLabel[] = ["Not started", "Working", "Waiting for author", "Waiting", "Needs answer", "On hold", "Backlog", "Merged", "Closed"];

const question: QuestionShape = {
  id: 7, kind: "decision", text: "The review found one blocking problem in src/parse.ts: the new branch never reads the trailing byte.",
  yesRuns: [{ word: "fix", parts: null }, { word: "merge", fullReview: false }], yesLine: "Fix the parser, then merge it when CI is green.", options: [],
};
const base = { head: null, goal: null, fullReview: false, weight: 5, people: { startedBy: null, approvedBy: null, heldBy: null, answeredBy: null }, queue: null, task: null, delayed: false };
const rowFacts = { priority: null, size: null, ci: null, comments: 0, reactions: 0, discord: 0, linked: null, labels: [] as string[], team: false, asksYou: false, waitsForRunner: false, duplicate: false };
const facts = (title: string, author: string) => ({ ...rowFacts, title, author, url: null, githubState: "open", draft: false, createdAt: "2026-11-28T10:00:00Z", updatedAt: "2026-11-29T01:00:00Z" });
type Facts = Partial<RowFacts> & { updatedAt?: string; githubState?: string; draft?: boolean };
const row = (repo: string, number: number, kind: "pr" | "issue", title: string, author: string, rest: Omit<Partial<ItemsRow>, keyof typeof rowFacts> & Pick<ItemsRow, "label" | "line">, more: Facts = {}): ItemsRow =>
  ({ item: { repo, number }, kind, ...facts(title, author), ...base, question: null, state: "idle" as never, ...rest, ...more } as ItemsRow);
const task = (id: number, kind: "review" | "implement" | "ci-fix" | "fix", runner: string) => ({ id, kind, scope: kind === "review" ? "full" as const : null, runner, since: "2026-11-29T02:00:00Z" });
const rows: ItemsRow[] = [
  row("photocraft", 12031, "pr", "Fix trailing byte in the PNG chunk reader", "mira", { state: "asking" as never, label: "Needs answer", line: "Needs an answer: fix the parser, then merge it when CI is green.", question, people: { ...base.people, startedBy: "mira" } },
    { asksYou: true, priority: "P1", size: "S", ci: "green", comments: 6, reactions: 2, discord: 3, linked: 12029, labels: ["bug", "png"], updatedAt: "2026-11-29T10:31:00Z" }),
  row("photocraft", 12040, "pr", "Add a crop tool shortcut", "lee", { state: "working" as never, label: "Working", line: "mira's Task Runner is reviewing 3f2a1c0", task: task(3, "review", "mira") },
    { priority: "P3", size: "S", ci: "pending", comments: 1, labels: ["enhancement"], team: true, updatedAt: "2026-11-29T10:20:00Z" }),
  row("designcraft", 1484, "issue", "Palette export loses alpha", "sam", { label: "Not started", line: "Not started. Say review, implement or merge to start it." },
    { priority: "P2", comments: 4, reactions: 7, discord: 1, labels: ["bug", "export", "color", "needs-repro"], updatedAt: "2026-11-29T09:58:00Z" }),
  row("photocraft", 12025, "pr", "Rework layer blending", "jo", { state: "parked" as never, label: "Waiting", delayed: true, line: "Waiting for mira's Task Runner (offline since 11-23 14:02)", task: task(4, "review", "mira") },
    { waitsForRunner: true, priority: "P2", size: "L", ci: "green", comments: 12, reactions: 1, labels: ["rendering"], team: true, updatedAt: "2026-11-29T09:40:00Z" }),
  row("craft-libs", 902, "pr", "Bump the image decoder to 0.25 and drop the vendored copy", "david", { state: "merging" as never, label: "Working", line: "In the merge queue, place 2 of 5: CI is running on batch 41", queue: { place: 2, of: 5, batch: 41 } },
    { priority: "P1", size: "M", ci: "pending", comments: 2, linked: 897, labels: ["dependencies"], team: true, updatedAt: "2026-11-29T09:31:00Z" }),
  row("texturecraft", 861, "pr", "Normal map baking leaves seams on mirrored UVs", "rin", { state: "author" as never, label: "Waiting for author", line: "Waiting for rin: the review asks for a test scene that shows the seam." },
    { priority: "P2", size: "M", ci: "red", comments: 5, labels: ["bug", "baking"], updatedAt: "2026-11-29T09:12:00Z" }),
  row("photocraft", 11931, "issue", "Healing brush smears across layer boundaries when the source is on a hidden layer", "kai", { state: "working" as never, label: "Working", line: "david's Task Runner is implementing it (try 2 of 3)", task: task(5, "implement", "david") },
    { priority: "P0", comments: 9, reactions: 4, discord: 6, linked: 12044, labels: ["bug", "brush", "regression"], updatedAt: "2026-11-29T08:55:00Z" }),
  row("wordcraft", 312, "pr", "Spell checker: load dictionaries lazily", "noor", { state: "held" as never, label: "On hold", line: "On hold by mira: waits for the dictionary format decision." },
    { priority: "P3", size: "XL", ci: "green", comments: 3, labels: ["performance"], team: true, updatedAt: "2026-11-28T22:40:00Z" }),
  row("designcraft", 1490, "pr", "Snap guides to artboard centre", "sam", { state: "done" as never, label: "Merged", line: "Merged by AutoCraft as mira at 22:10." },
    { size: "S", ci: "green", comments: 2, linked: 1471, team: true, githubState: "merged", updatedAt: "2026-11-28T22:10:00Z" }),
  row("craft-libs", 897, "issue", "Font fallback picks a bitmap face on Windows", "ana", { state: "backlog" as never, label: "Backlog", line: "Backlog: david moved it there." },
    { priority: "P4", duplicate: true, comments: 1, labels: ["windows", "fonts"], updatedAt: "2026-11-28T18:03:00Z" }),
  row("photocraft", 12012, "pr", "Export: keep ICC profile when saving WebP", "jo", { state: "working" as never, label: "Working", line: "Fixing CI: a clippy warning in export/webp.rs", task: task(6, "ci-fix", "mira") },
    { priority: "P2", size: "S", ci: "red", comments: 3, linked: 11990, labels: ["export"], updatedAt: "2026-11-28T17:30:00Z" }),
  row("texturecraft", 858, "pr", "Draft: procedural noise node graph", "rin", { label: "Not started", line: "Not started. Say review, implement or merge to start it." },
    { size: "XL", draft: true, updatedAt: "2026-11-28T15:12:00Z" }),
];
const GH_BODY = `The chunk reader stops one byte short when a chunk ends exactly on a buffer boundary, so the CRC check reads the next chunk's length byte.

### Change

- \`src/png/chunk.rs\`: read the trailing byte before the CRC.
- \`src/png/stream.rs\`: keep the 4 KiB window; no change to buffering.

### Testing

1. Open \`fixtures/boundary-4096.png\`.
2. Export as PNG and compare the CRC of every chunk.

Before the fix the third chunk failed its CRC on every run. After the fix all chunks pass.`;
const GH_COMMENTS = [
  "Thanks. Could you add the fixture to the repo so CI runs it?",
  "Added \`fixtures/boundary-4096.png\` and a test that reads every chunk of it.",
  "The streaming reader must not buffer the whole chunk. Can the trailing byte be read from the window instead?",
  "Done: it reads from the window now. The test still passes.",
];
const counts = Object.fromEntries(LABELS.map((l) => [l, rows.filter((r) => r.label === l).length])) as Record<ViewLabel, number>;

const detail = (r: ItemsRow): ItemResponse => ({
  ...r, head: r.kind === "pr" ? "3f2a1c0" : null, parts: [{ n: 1, title: "Read the trailing byte", state: "planned" }, { n: 2, title: "Add a regression test", state: "planned" }] as never, link: null, canAct: mockRole() !== "viewer",
  // One item of each composer state: a runner of the sender's own, other users' Interactive slots all in use, and none. Viewers get none.
  talk: mockRole() === "viewer" ? null : r.item.number === 12025 ? { state: "none", changes: false } : r.item.number === 12040 ? { state: "busy", ahead: 3, changes: false } : { state: "own", changes: true },
});

const at = (hhmm: string, day = 29) => `2026-11-${day}T${hhmm}:00Z`;
const run = (o: { id: number; runner: string; model: string; turns: number; minutes: number; cost: number; outcome: "replied" | "needs-decision" | "pushed"; from: string; try?: number; error?: string; agentRun?: number }) => ({
  id: o.id, try: o.try ?? 1, runner: o.runner, claimedAt: at(o.from), endedAt: new Date(Date.parse(at(o.from)) + o.minutes * 60_000).toISOString(), end: o.error ? "infra" as const : "outcome" as const,
  outcome: o.error ? null : o.outcome, layer: null, turns: o.turns, cost: o.cost, model: o.model, durationMs: o.minutes * 60_000, error: o.error ?? null, agentRun: o.agentRun ?? null, progress: null as string | null,
});
const evTask = (id: number, kind: "review" | "fix" | "do", scope: string | null, by: string, outcome: "replied" | "needs-decision", summary: string) => ({
  id, kind, scope, state: "done" as const, outcome, requestedBy: by, requestedVia: "github" as const, endedAt: null, summary, reply: null,
});
/** The log of photocraft#12031 (the item the design walks through); other items get its first lines. */
const LOG: ItemEntry[] = [
  { id: "e1", at: at("21:02", 28), group: "github", actor: "lee", line: "Pull request opened", cost: null, kind: "event", event: "opened", via: null },
  { id: "e2", at: at("21:02", 28), group: "github", actor: "lee", line: "lee pushed 3f2a1c0", cost: null, kind: "event", event: "head-moved", via: null },
  { id: "e4", at: at("08:14"), group: "people", actor: "mira", line: "Started by mira: full review, then merge when it is clean. Approved for merge by mira.", cost: null, kind: "said", via: "github", text: "@autocraftbot review and merge", reply: "Started by mira: full review, then merge when it is clean. Approved for merge by mira.", answers: null, key: null, waiting: false, to: null },
  { id: "t6", at: at("08:15"), group: "autocraft", actor: "mira", line: "Review (full): replied", cost: 0.42, kind: "task", task: evTask(6, "review", "full", "mira", "replied", "One blocking problem: the reader drops the trailing byte."), runs: [run({ id: 61, runner: "mira", model: "opus", turns: 31, minutes: 18, cost: 0.42, outcome: "replied", from: "08:15" })] },
  { id: "w7", at: at("08:33"), group: "autocraft", actor: null, line: "Posted review as mira", cost: null, kind: "write", action: "review-post", identity: "person", as: "mira", state: "done", url: null, error: null },
  { id: "w8", at: at("08:33"), group: "bookkeeping", actor: null, line: "Edited comment as the app", cost: null, kind: "write", action: "pr-status-comment-edit", identity: "app", as: null, state: "done", url: null, error: null },
  { id: "w8b", at: at("08:33"), group: "github", actor: null, line: "CI passed on 3f2a1c0", cost: null, kind: "event", event: "checks-changed", via: null },
  { id: "e8c", at: at("08:34"), group: "bookkeeping", actor: null, line: "Labels synced: bug, png", cost: null, kind: "event", event: "labels-synced" as never, via: null },
  { id: "t9", at: at("08:34"), group: "autocraft", actor: null, line: "Fix: needs a decision", cost: 0.14, kind: "task", task: evTask(9, "fix", null, "mira", "needs-decision", "The fix goes against a maintainer statement."), runs: [
    run({ id: 90, runner: "mira", model: "sonnet", turns: 2, minutes: 1, cost: 0.03, outcome: "needs-decision", from: "08:34", error: "The workspace pod was evicted before the first build.", agentRun: 4410 }),
    run({ id: 91, runner: "mira", model: "sonnet", turns: 12, minutes: 7, cost: 0.11, outcome: "needs-decision", from: "08:35", try: 2, agentRun: 4411 })] },
  { id: "q7", at: at("08:41"), group: "autocraft", actor: null, line: `Asked: ${question.text}`, cost: null, kind: "question", question: { ...question, state: "open", askedAt: at("08:41"), answeredBy: null, answerText: null, withdrawnWhy: null } },
  { id: "e12", at: at("09:05"), group: "people", actor: "david", line: "Asked AutoCraft. david's Task Runner reads it.", cost: null, kind: "said", via: "discord", text: "is the streaming rule still right for chunks under 64 KiB? those are tiny", reply: "Asked AutoCraft. david's Task Runner reads it.", answers: null, key: null, waiting: false, to: null },
  { id: "t13", at: at("09:05"), group: "autocraft", actor: "david", line: "The requested change (read-only): replied", cost: 0.04, kind: "task", task: { ...evTask(13, "do", "read-only", "david", "replied", "Answered david."), requestedVia: "discord", endedAt: at("09:06"), reply: "Yes. The rule is about the reader's memory, not the chunk size: a 64 KiB chunk read whole is small, but the reader must also handle **4 GiB** chunks the same way. Reading the trailing byte from the window keeps both cases streaming." }, runs: [run({ id: 131, runner: "david", model: "sonnet", turns: 4, minutes: 1, cost: 0.04, outcome: "replied", from: "09:05" })] },
  { id: "cH5", at: at("09:20"), group: "github", actor: "lee", line: "lee commented", cost: null, kind: "github", what: "comment", review: null, url: null },
  { id: "e14", at: at("09:31"), group: "people", actor: "lee", line: "lee: @david the window is 4 KiB, so the trailing byte is always in it", cost: null, kind: "said", via: "dashboard", text: "@david the window is 4 KiB, so the trailing byte is always in it", reply: "", answers: null, key: null, waiting: false, to: ["david"] },
  { id: "t15", at: at("09:40"), group: "autocraft", actor: "mira", line: "Review (delta): running", cost: null, kind: "task", task: { ...evTask(15, "review", "delta", "mira", "replied", ""), state: "running" as never, outcome: null as never, summary: null }, runs: [{ ...run({ id: 151, runner: "mira", model: "opus", turns: 3, minutes: 0, cost: 0, outcome: "replied", from: "09:40", agentRun: 5100 }), endedAt: null, end: null, outcome: null, durationMs: null, progress: "Running cargo test -p png" }] },
  { id: "e16", at: at("09:41"), group: "people", actor: "mira", line: "mira: does the delta review cover the new fixture too?", cost: null, kind: "said", via: "dashboard", text: "does the delta review cover the new fixture too?", reply: "", answers: null, key: null, waiting: true, to: null },
];

export function createV2Mock(me: { login: string }): Pick<Api, "v2"> {
  return {
    v2: {
      enabled: () => wait({ on: true }, 10),
      items: (q) => {
        // The mock applies the label and the search's words; qualifiers are the server's (src/data/views/core-query.ts).
        const words = q.q ? parseItemQuery(q.q).text.toLowerCase() : "";
        const shown = rows.filter((r) => (!q.label || r.label === q.label) && (!words || `${r.item.repo}#${r.item.number} ${r.title}`.toLowerCase().includes(words)));
        const presets = Object.fromEntries(PRESETS.map((p) => [p.id, p.id === "needs" ? rows.filter((r) => r.question).length : rows.length]));
        return wait<ItemsResponse>({ rows: shown, counts, presets, unknown: [], repos: [...new Set(rows.map((r) => r.item.repo))], next: null });
      },
      item: (repo, number) => {
        const r = rows.find((x) => x.item.repo === repo && x.item.number === number);
        return r ? wait(detail(r)) : Promise.reject(new Error(`no item ${repo}#${number}`));
      },
      home: () => wait<HomeResponse>({ counts, inbox: rows.filter((r) => r.question).map((r) => ({ ...r, question: r.question! })),
        notes: [{ ...rows[1]!, note: { from: "lee", text: `@${me.login} can you check the shortcut clash with the crop tool?`, at: "2026-11-29T02:10:00Z" } }], delayed: rows.filter((r) => r.delayed), repos: [], running: [], runners: [{ login: me.login, runs: 1 }] }),
      queue: () => wait({ repos: [] }),
      agents: () => wait({ queued: [], running: [], recent: [], byRunner: [] }),
      github: (repo, number) => {
        const r = rows.find((x) => x.item.repo === repo && x.item.number === number);
        return wait({ item: { repo, number }, url: r?.url ?? null, author: r?.author ?? null, body: GH_BODY, ci: r?.ci === "green" ? "3 checks passed" : null,
          comments: Array.from({ length: Math.min(r?.comments ?? 0, 6) }, (_, i) => ({ id: `c${i}`, kind: "comment", author: i % 2 ? "mira" : r?.author ?? "lee", at: `2026-11-29T0${i}:10:00Z`, reviewState: null, body: GH_COMMENTS[i % GH_COMMENTS.length]! })) });
      },
      events: (repo, number, before) => {
        // One page of the newest entries, then the rest, so the earlier-entries button shows.
        const all = repo === "photocraft" && number === 12031 ? LOG : LOG.slice(0, 2);
        const cut = Math.max(0, all.length - 9);
        const entries = before ? all.slice(0, cut) : all.slice(cut);
        return wait<ItemEventsResponse>({ item: { repo, number }, entries, older: !before && cut > 0 ? "older" : null, cost: all.reduce((s, e) => s + (e.cost ?? 0), 0) });
      },
      notesRead: () => wait({ read: 0 }),
      stats: () => wait({ now: new Date().toISOString(), days: 7, kinds: [{ kind: "review", done: 12, pushed: 0, replied: 11, nothing: 1, needsDecision: 0, failed: 0, cancelled: 0, infraFailures: 1 }], queued: 1, running: 1, cost: 4.2 }),
      request: (b) => {
        const text = b.text.trim();
        // Mock: a message containing "fail" shows the failed send.
        if (/fail/i.test(text)) return new Promise((_, no) => setTimeout(() => no(new Error("the server did not answer in time")), 900));
        const to = /^@([\w-]+)/.exec(text)?.[1];
        const result: RequestResult = to ? { kind: "noted", said: `note:mock-${Date.now()}`, to: [to], line: `Note to ${to}.` }
          : /^(yes|approve|lgtm|go|merge|hold|review)\b/i.test(text) ? { kind: "refused", code: "not-applicable", line: "Mock: a plain command would run here." }
          : { kind: "waiting", said: `message:mock-${Date.now()}`, talk: { state: "own", changes: true }, line: "Waiting for a Task Runner to read this." };
        return wait({ result, item: null }, 900);
      },
    },
  };
}
