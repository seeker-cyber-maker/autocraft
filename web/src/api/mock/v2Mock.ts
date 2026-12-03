// Mock of the new core's dashboard API: a few items in different states, and a request call that answers with a confirmation line.
import type { Api } from "../client";
import { nowMs } from "../../lib/format";
import { mockRole } from "./mockApi";
import { parseItemQuery, PRESETS } from "../../../../src/core/item-query.ts";
import type { CostResponse, HeadlineResponse, HomeResponse, RatesResponse, SpendTotals, ItemEntry, ItemEventsResponse, ItemResponse, ItemsResponse, ItemsRow, CarFeedEntry, QueueCarShape, QueueCheckShape, QueueEntryShape, QueueResponse, QuestionShape, RequestResult, RowFacts, ViewLabel } from "../v2";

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
  row("craft-libs", 902, "pr", "Bump the image decoder to 0.25 and drop the vendored copy", "david", { state: "merging" as never, label: "Working", line: "Waiting for CI on car 2 (#131) (3 of 5 checks running); ends when the checks settle.", queue: { place: 2, of: 5, batch: 41, car: { index: 2, of: 3, minutesLeft: 10, pr: { number: 131, url: "https://github.com/storytold/craft-libs/pull/131" } } } },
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

/** An issue's plan as the item page shows it. */
const PLAN: NonNullable<ItemResponse["plan"]> = {
  rev: 2, head: "9c0d1e2f", current: true,
  plan: {
    approach: "Write the header row from the column names before the first data row, in the exporter that every CSV path goes through, so the dialog and the command line both get it.",
    files: [{ path: "src/export/csv.rs", change: "Write the header from the table's column names before the rows." }, { path: "src/export/mod.rs", change: "Pass the column names to the CSV writer." }],
    tests: [{ path: "tests/it/export.rs", change: "Export a two-column table and check that the first line is the header." }],
    risks: ["Column names with commas or quotes need the same escaping as cells."],
    size: "S",
  },
};

const detail = (r: ItemsRow): ItemResponse => ({
  ...r, head: r.kind === "pr" ? "3f2a1c0" : null, parts: [{ n: 1, title: "Read the trailing byte", state: "planned" }, { n: 2, title: "Add a regression test", state: "planned" }] as never, link: null, canAct: mockRole() !== "viewer", heldOutside: r.item.number === 12040,
  plan: r.kind === "issue" ? PLAN : null, planned: r.kind === "issue",
  // One item of each composer state: a runner of the sender's own, other users' Interactive slots all in use, and none. Viewers get none.
  talk: mockRole() === "viewer" ? null : r.item.number === 12025 ? { state: "none", changes: false } : r.item.number === 12040 ? { state: "busy", ahead: 3, changes: false } : { state: "own", changes: true },
  duplicates: r.item.number === 12031 ? [
    { item: { repo: "photocraft", number: 11987 }, kind: "pr", title: "PNG reader drops the last byte of a chunk", state: "open", draft: false, main: true },
    { item: { repo: "photocraft", number: 12044 }, kind: "pr", title: "Fix off-by-one in chunk length", state: "closed", draft: false, main: false },
  ] : [],
});

const at = (hhmm: string, day = 29) => `2026-11-${day}T${hhmm}:00Z`;
const run = (o: { id: number; runner: string; model: string; turns: number; minutes: number; cost: number; outcome: "replied" | "needs-decision" | "pushed"; from: string; try?: number; error?: string; agentRun?: number }) => ({
  id: o.id, try: o.try ?? 1, runner: o.runner, claimedAt: at(o.from), endedAt: new Date(Date.parse(at(o.from)) + o.minutes * 60_000).toISOString(), end: o.error ? "infra" as const : "outcome" as const,
  outcome: o.error ? null : o.outcome, layer: null, turns: o.turns, cost: o.cost, model: o.model, durationMs: o.minutes * 60_000, error: o.error ?? null, agentRun: o.agentRun ?? null, progress: null as string | null, preparing: null as "packages" | "workspace" | null,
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
  { id: "t15", at: at("09:40"), group: "autocraft", actor: "mira", line: "Review (delta): running", cost: null, kind: "task", task: { ...evTask(15, "review", "delta", "mira", "replied", ""), state: "running" as never, outcome: null as never, summary: null }, runs: [{ ...run({ id: 151, runner: "mira", model: "opus", turns: 3, minutes: 0, cost: 0, outcome: "replied", from: "09:40", agentRun: 5100 }), endedAt: null, end: null, outcome: null, durationMs: null, progress: "Running cargo test -p png", toolCalls: 28, preparing: "packages" }] },
  { id: "e16", at: at("09:41"), group: "people", actor: "mira", line: "mira: does the delta review cover the new fixture too?", cost: null, kind: "said", via: "dashboard", text: "does the delta review cover the new fixture too?", reply: "", answers: null, key: null, waiting: true, to: null },
  { id: "e17", at: at("09:43"), group: "people", actor: "mira", line: "Asked: rename the reader test to chunk_reader_trailing_byte", cost: null, kind: "said", via: "dashboard", text: "do rename the reader test to chunk_reader_trailing_byte", reply: "Queued: rename the reader test to chunk_reader_trailing_byte.", answers: null, key: "request:dashboard:mock-17", waiting: false, to: null, withdrawnBy: "mira" },
  { id: "t18", at: at("09:43"), group: "autocraft", actor: "mira", line: "The requested change (push): cancelled", cost: null, kind: "task", task: { ...evTask(18, "do", "push", "mira", "replied", ""), state: "cancelled" as never, outcome: null as never, summary: null, requestedVia: "dashboard" }, runs: [] },
  { id: "e19", at: at("09:46"), group: "people", actor: "mira", line: "Asked: does the 4 GiB case have a fixture?", cost: null, kind: "said", via: "dashboard", text: "ask does the 4 GiB case have a fixture?", reply: "Asked: does the 4 GiB case have a fixture?", answers: null, key: "request:dashboard:mock-19", waiting: false, to: null, withdrawable: true },
  { id: "t20", at: at("09:46"), group: "autocraft", actor: "mira", line: "The requested change (read-only): queued", cost: null, kind: "task", task: { ...evTask(20, "do", "read-only", "mira", "replied", ""), state: "queued" as never, outcome: null as never, summary: null, requestedVia: "dashboard" }, runs: [] },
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
        notes: [{ ...rows[1]!, note: { from: "lee", text: `@${me.login} can you check the shortcut clash with the crop tool?`, at: "2026-11-29T02:10:00Z" } }], delayed: rows.filter((r) => r.delayed), repos: [], running: [], runners: [{ login: me.login, runs: 1 }], runnerCount: { connected: 1, runs: 1 } }),
      queue: () => wait(queueMock()),
      agents: () => wait({ queued: [], running: [], recent: [], byRunner: [] }),
      github: (repo, number) => {
        const r = rows.find((x) => x.item.repo === repo && x.item.number === number);
        return wait({ item: { repo, number }, url: r?.url ?? null, author: r?.author ?? null, body: GH_BODY, ci: r?.ci === "green" ? "3 checks passed" : null,
          ciLog: r?.ci === "green" ? "/ci/41/log" : null, comments: Array.from({ length: Math.min(r?.comments ?? 0, 6) }, (_, i) => ({ id: `c${i}`, kind: "comment", author: i % 2 ? "mira" : r?.author ?? "lee", at: `2026-11-29T0${i}:10:00Z`, reviewState: null, body: GH_COMMENTS[i % GH_COMMENTS.length]! })) });
      },
      events: (repo, number, before) => {
        // One page of the newest entries, then the rest, so the earlier-entries button shows.
        const all = repo === "photocraft" && number === 12031 ? LOG : LOG.slice(0, 2);
        const cut = Math.max(0, all.length - 9);
        const entries = before ? all.slice(0, cut) : all.slice(cut);
        return wait<ItemEventsResponse>({ item: { repo, number }, entries, older: !before && cut > 0 ? "older" : null, cost: all.reduce((s, e) => s + (e.cost ?? 0), 0) });
      },
      notesRead: () => wait({ read: 0 }),
      withdraw: (_repo, _number, key) => {
        const i = LOG.findIndex((e) => e.kind === "said" && e.key === key);
        const e = LOG[i];
        if (!e || e.kind !== "said" || !e.withdrawable) return Promise.reject(new Error("Nothing of this message waits for a Task Runner."));
        const { withdrawable: _w, ...rest } = e;
        LOG[i] = { ...rest, withdrawnBy: me.login };
        const task = LOG[i + 1];
        if (task?.kind === "task") LOG[i + 1] = { ...task, line: task.line.replace(/queued$/, "cancelled"), task: { ...task.task, state: "cancelled" } };
        return wait({ line: `${me.login} withdrew their message: task 20 (do) cancelled`, item: null });
      },
      stats: () => wait({ now: new Date().toISOString(), days: 7, kinds: [{ kind: "review", done: 12, pushed: 0, replied: 11, nothing: 1, needsDecision: 0, failed: 0, cancelled: 0, infraFailures: 1 }], queued: 1, running: 1, cost: 4.2 }),
      statsHeadline: (days) => wait(mockHeadline(days)),
      statsCost: (days) => (mockRole() === "viewer" ? Promise.reject(new Error("operators and maintainers only")) : wait(mockCost(days))),
      statsRates: (window) => wait(mockRates(window)),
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

// The merge queue: craft-libs with three stacked cars (the bottom one green and landing, one running, one building), four PRs waiting
// for company, one ejected PR and two landed cars; photocraft and designcraft have nothing queued.
const QUEUE_PRS: [number, string, string][] = [
  [902, "Bump the image decoder to 0.25 and drop the vendored copy", "david"], [911, "Share one glyph cache between text layers", "mira"],
  [915, "Fix the colour profile lookup on big-endian hosts", "lee"], [918, "Add a fast path for opaque blits", "jo"],
  [920, "Read EXIF orientation before decoding", "sam"], [923, "Make the font fallback list configurable", "mira"],
  [925, "Stop logging the full path on cache misses", "lee"], [927, "Retry the atlas upload once on a lost device", "david"],
  [929, "Handle zero-width joiners in the shaper", "jo"], [931, "Move the noise generator into its own crate", "sam"],
];
function queueMock(): QueueResponse {
  const now = nowMs();
  const iso = (min: number) => new Date(now + min * 60_000).toISOString();
  const entry = (i: number): QueueEntryShape => {
    const [number, title, author] = QUEUE_PRS[i]!;
    return { title, author, url: null, githubState: "open", draft: false, createdAt: iso(-600), updatedAt: iso(-20), item: { repo: "craft-libs", number }, place: i + 1,
      approver: "mira", weight: 5, head: "4c1d2e0", batch: null, redMain: false, line: "In the merge queue", label: "Working", delayed: false, refused: null };
  };
  const chk = (name: string, state: QueueCheckShape["state"], startMin: number | null, endMin: number | null, role: QueueCheckShape["role"] = "required", url: string | null = `https://github.com/example/craft-libs/actions/runs/${name.length}`): QueueCheckShape =>
    ({ name, role, state, startedAt: startMin === null ? null : iso(startMin), completedAt: endMin === null ? null : iso(endMin), url });
  const ev = (min: number, kind: CarFeedEntry["kind"], x: Partial<CarFeedEntry> = {}): CarFeedEntry => ({ at: iso(min), kind, number: null, text: null, from: null, ...x });
  const base = (id: number, index: number, phase: QueueCarShape["phase"], members: number[], openedMin: number, ciMin: number | null) => ({
    id, index, of: 4, state: phase === "building" ? "checking" : "open", phase, pr: phase === "building" ? null : 4400 + id, prUrl: phase === "building" ? null : `https://github.com/example/craft-libs/pull/${4400 + id}`,
    members, minutesLeft: null, ciEndsAt: ciMin === null ? null : iso(ciMin + 24), failedJob: null as string | null, openedAt: iso(openedMin), ciStartedAt: ciMin === null ? null : iso(ciMin),
  });
  const cars: QueueCarShape[] = [
    { ...base(41, 1, "green", [902, 911, 915], -28, -25), checks: [chk("AutoCraft CI", "passed", -25, -3, "required", "/ci/47/log"), chk("CodeQL", "passed", -25, -9), chk("Lockfile", "passed", -25, -20, "optional")],
      wait: { kind: "green" }, waitText: "green; it lands next", feed: [ev(-28, "opened"), ev(-25, "ci-started")] },
    { ...base(42, 2, "running", [918, 920], -12, -9), checks: [chk("AutoCraft CI", "running", -9, null, "required", "/ci/48/log"), chk("CodeQL", "passed", -9, -2), chk("Analyze", "passed", -9, -3), chk("Docs", "skipped", -9, -8), chk("Lockfile", "pending", null, null, "optional")],
      wait: { kind: "checks", pending: ["AutoCraft CI"] }, waitText: "waiting for AutoCraft CI; checks: 2 of 5 passed, 2 running", feed: [ev(-12, "opened"), ev(-9, "ci-started"), ev(-6, "left", { number: 919, text: "it was closed" })] },
    { ...base(43, 3, "fixing", [923, 925], -50, -46), failedJob: "docs (scorecard)", checks: [chk("AutoCraft CI", "failed", -46, -30, "required", "/ci/46/log"), chk("CodeQL", "passed", -46, -38)],
      wait: { kind: "fixing", job: "docs (scorecard)", task: 51234 }, waitText: "docs (scorecard) failed with no PR named in the log; a model triages it in task #51234", feed: [ev(-50, "opened"), ev(-46, "ci-started"), ev(-30, "failed", { text: "docs (scorecard)" })] },
    { ...base(44, 4, "building", [927], -3, null), checks: [], wait: { kind: "building", note: null }, waitText: "building the car", feed: [ev(-3, "opened")] },
  ];
  return { repos: [
    { repo: "craft-libs", entries: QUEUE_PRS.map((_, i) => entry(i)),
      cars,
      wait: { kind: "quiet", until: iso(2) },
      ejected: [{ item: { repo: "craft-libs", number: 897 }, title: "Inline the row filter in the PNG encoder", at: iso(-95), reason: "Its car failed in test (ubuntu): png::filters::paeth_roundtrip, and the same car without it passed" }],
      landed: [
        { id: 40, pr: 4440, prUrl: "https://github.com/example/craft-libs/pull/4440", at: iso(-70), members: [{ item: { repo: "craft-libs", number: 889 }, title: "Cache the parsed font tables" }, { item: { repo: "craft-libs", number: 893 }, title: "Clamp the blur radius to the image size" }],
          feed: [ev(-100, "opened"), ev(-96, "ci-started"), ev(-72, "failed", { text: "test (ubuntu)" }), ev(-71, "rerun"), ev(-70, "landed")] },
        { id: 39, pr: 4439, prUrl: "https://github.com/example/craft-libs/pull/4439", at: iso(-140), members: [{ item: { repo: "craft-libs", number: 885 }, title: "Drop the unused SIMD feature flag" }], feed: [ev(-165, "opened"), ev(-160, "ci-started"), ev(-140, "landed")] },
      ] },
    { repo: "photocraft", entries: [], cars: [], wait: null, ejected: [], landed: [] },
    { repo: "designcraft", entries: [], cars: [], wait: null, ejected: [], landed: [] },
  ] };
}

// ---- Stats: spend and model-call rates ----------------------------------------------------------------------------------------------

const MOCK_MODELS = [{ model: "claude-opus-4-5", usd: 0.92, tok: 61_000 }, { model: "claude-sonnet-4-5", usd: 0.18, tok: 38_000 }, { model: "claude-haiku-4-5", usd: 0.012, tok: 9_000 }, { model: "jev-1", usd: 0.0004, tok: 1_200 }];
/** A repeatable wobble in 0.4..1.6 for day `i` and series `k`. */
const wobble = (i: number, k: number) => 0.4 + ((Math.sin(i * 1.7 + k * 2.3) + 1) / 2) * 1.2;
const spend = (calls: number, usdPer: number, tok: number, unpriced = 0): SpendTotals =>
  ({ calls, input: Math.round(calls * tok * 0.12), output: Math.round(calls * tok * 0.05), cacheRead: Math.round(calls * tok * 0.78), cacheWrite: Math.round(calls * tok * 0.05), usd: Math.round(calls * usdPer * 100) / 100, unpriced });

function mockHeadline(days: number): HeadlineResponse {
  const DAY = 86_400_000;
  const start = Math.floor(Date.now() / DAY) * DAY - (days - 1) * DAY;
  const perDay = Array.from({ length: days }, (_, i) => ({ day: new Date(start + i * DAY).toISOString().slice(0, 10), ours: Math.round(18 * wobble(i, 0) + i), others: Math.round(9 * wobble(i, 3)) }));
  const ours = perDay.reduce((a, d) => a + d.ours, 0);
  return { now: new Date().toISOString(), days, from: new Date(start).toISOString(), perDay, merged: ours + perDay.reduce((a, d) => a + d.others, 0), mergedOurs: ours, reviewed: 14 * days, implemented: 3 * days, backlog: 25_308, backlogChange: days === 7 ? -38 : 21 };
}

const MOCK_STEPS = [["review", "Review", 0.41], ["fixup", "Fix-up", 0.27], ["implement", "Implement", 0.18], ["premerge", "Pre-merge check", 0.08], ["read", "Read a message", 0.04], ["triage", "Triage", 0.02]] as const;

function mockCost(days: number): CostResponse {
  const DAY = 86_400_000;
  const start = Math.floor(Date.now() / DAY) * DAY - (days - 1) * DAY;
  const perModel = MOCK_MODELS.map((m) => ({ ...m, calls: 0 }));
  const perDay = Array.from({ length: days }, (_, i) => {
    const models = perModel.map((m, k) => {
      const calls = Math.round([14, 40, 120, 300][k]! * wobble(i, k));
      m.calls += calls;
      return { model: m.model, usd: Math.round(calls * m.usd * 100) / 100, calls };
    });
    const usd = models.reduce((a, m) => a + m.usd, 0);
    // That day's spend spread over the steps, with some wobble so the stack changes from day to day.
    const weights = MOCK_STEPS.map(([, , f], k) => f * wobble(i, k + 4));
    const w = weights.reduce((a, x) => a + x, 0);
    const steps = MOCK_STEPS.map(([step], k) => ({ step: step as string, usd: Math.round((usd * weights[k]!) / w * 100) / 100 })).filter((x) => x.usd > 0).sort((a, b) => b.usd - a.usd);
    return { day: new Date(start + i * DAY).toISOString().slice(0, 10), usd, calls: models.reduce((a, m) => a + m.calls, 0), models: models.filter((m) => m.usd > 0).map(({ model, usd }) => ({ model, usd })).sort((a, b) => b.usd - a.usd), steps };
  });
  const models = perModel.map((m) => ({ model: m.model, ...spend(m.calls, m.usd, m.tok, m.model === "jev-1" ? 12 : 0) }));
  const sum = (rows: SpendTotals[]): SpendTotals => rows.reduce((a, r) => ({ calls: a.calls + r.calls, input: a.input + r.input, output: a.output + r.output, cacheRead: a.cacheRead + r.cacheRead, cacheWrite: a.cacheWrite + r.cacheWrite, usd: a.usd + r.usd, unpriced: a.unpriced + r.unpriced }), { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, usd: 0, unpriced: 0 });
  const total = sum(models);
  const share = (f: number): SpendTotals => ({ calls: Math.round(total.calls * f), input: Math.round(total.input * f), output: Math.round(total.output * f), cacheRead: Math.round(total.cacheRead * f), cacheWrite: Math.round(total.cacheWrite * f), usd: Math.round(total.usd * f * 100) / 100, unpriced: 0 });
  const repos = [["photocraft", 0.46], ["designcraft", 0.22], ["craft-libs", 0.17], ["wordcraft", 0.1], [null, 0.05]] as const;
  return {
    now: new Date().toISOString(), days, from: new Date(start).toISOString(), total, perDay,
    models: models.sort((a, b) => b.usd - a.usd),
    steps: MOCK_STEPS.map(([step, title, f]) => ({ step, title, ...share(f) })),
    repos: repos.map(([repo, f]) => ({ repo, ...share(f) })),
  };
}

function mockRates(window: "24h" | "7d"): RatesResponse {
  const hourly = window === "24h";
  const step = hourly ? 3_600_000 : 86_400_000;
  const n = hourly ? 24 : 7;
  const start = Math.floor(Date.now() / step) * step + step - n * step;
  const stages = [["triage", "Triage", 30], ["review", "Review", 6], ["fixup", "Fix-up", 4], ["implement", "Implement", 1.5], ["premerge", "Pre-merge check", 3]] as const;
  return {
    window, bucket: hourly ? "hour" : "day",
    stages: stages.map(([s, title, per], k) => ({ step: s, title, buckets: Array.from({ length: n }, (_, i) => {
      const runs = Math.round(per * (hourly ? 1 : 24) * wobble(i, k));
      return { t: new Date(start + i * step).toISOString(), runs, items: Math.round(runs * (s === "triage" ? 4 : 1)), failed: (i + k) % 7 === 3 ? 1 : 0 };
    }) })),
  };
}
