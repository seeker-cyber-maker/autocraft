// The one state line (design 5.1, 8.3), for every state, wait kind and question kind, through i18n. Each names what ends it. T1.9.
import type { ItemRow, Question, Wait } from "./contract.ts";
import { delayedAfter, UPSTREAM_POLL_MS } from "./contract.ts";
import { DEPS_GIVE_UP_FAILS } from "../deps/policy.ts";
import type { Command } from "../commands/contract.ts";
import type { Task } from "../task/contract.ts";
import { locale as activeLocale, setLocale, t } from "../i18n/index.ts";

/** Runs `fn` with the given locale active (the i18n module holds one process-wide locale), then restores the previous one. */
function inLocale<T>(locale: string | undefined, fn: () => T): T {
  if (!locale || locale === activeLocale()) return fn();
  const before = activeLocale();
  setLocale(locale);
  try {
    return fn();
  } finally {
    setLocale(before);
  }
}

/** "11-23 14:02" from an ISO time. */
const when = (iso: string): string => `${iso.slice(5, 10)} ${iso.slice(11, 16)}`;
const short = (sha: string): string => sha.slice(0, 7);
const oneLine = (text: string, max = 200): string => {
  const s = text.replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};
const refTail = (ref: string): string => ref.slice(ref.indexOf(":") + 1);
const itemName = (k: { repo: string; number: number }): string => `${k.repo}#${k.number}`;

/** A command as one short phrase ("fix 1, 3", "review and merge"): what a yes runs. */
export function commandText(c: Command): string {
  switch (c.word) {
    case "yes": return "yes";
    case "review": return "review";
    case "merge": return c.fullReview ? "review and merge" : "merge";
    case "implement": return c.thenMerge ? "implement and merge" : "implement";
    case "fix": return c.parts ? `fix ${c.parts.join(", ")}` : "fix-up";
    case "drop": return `drop ${c.part}`;
    case "do": return `${c.form === "push" ? "do" : "ask"} ${oneLine(c.instructions, 80)}`;
    case "ask-author": return c.words ? `ask author ${oneLine(c.words, 80)}` : "ask author";
    case "weight": return `weight ${c.weight}`;
    case "ignore": return `ignore ${c.target}`;
    case "close": return c.reason?.as === "duplicate" ? `close as duplicate of ${itemName(c.reason.of)}` : c.reason ? `close as ${c.reason.as}` : "close";
    default: return c.word;
  }
}

export function commandsText(commands: Command[]): string {
  return commands.length ? commands.map(commandText).join(", then ") : "nothing";
}

/**
 * A state sentence and its headline. `line` names the state, its details and what ends it; `head` is its first clause without
 * the details (the runner, counts in parentheses, what ends the wait), which the GitHub status comment shows, so that comment
 * is not edited at every check that settles. `head` has no closing punctuation: headline() adds it.
 */
export type Said = { line: string; head: string };

const said = (line: string, head: string): Said => ({ line, head });

/** Free text inside a headline: up to its first `;`, without parenthesised asides. */
const plain = (s: string): string => s.split(";")[0]!.replace(/\s*\([^()]*\)/g, "");

/** The headline as a sentence. */
export const headline = (s: Said): string => `${s.head.trim().replace(/[.:,]+$/, "")}.`;

/**
 * What a task is doing, as a phrase; `runner` is the login whose Task Runner has it. `held`: why the task's call waits for a Task
 * Runner to take it (view.ts heldCallOf), which the phrase says instead of naming the runner as running it.
 */
function taskPhrase(task: Task, runner: string | null, held: string | null): Said {
  if (held && task.kind !== "update") return said(t("{why}; ends when a Task Runner takes the {task} task's call.", { why: held, task: task.kind }), plain(held));
  const what = (() => {
    switch (task.kind) {
      case "review":
        switch (task.scope) {
          case "delta": return t("Reviewing the new commits");
          case "final": return t("Making the final check before the merge");
          case "post-merge": return t("Reviewing the merged change");
          case "issue": return t("Reviewing the issue");
          default: return t("Reviewing the PR");
        }
      case "fix": return t("Fixing the planned parts");
      case "ci-fix": return t("Fixing the failing checks");
      case "conflict": return t("Resolving the conflict with the default branch");
      case "update": return t("Updating the branch");
      case "implement": return t("Implementing the issue");
      case "do": return task.scope === "read-only" ? t("Answering a question") : t("Making the requested change");
    }
  })();
  const who = task.kind === "update" ? t("run by AutoCraft") : runner ? t("on {login}'s Task Runner", { login: runner }) : t("waiting for a Task Runner to claim it");
  return said(t("{what} ({who}); ends when the run finishes.", { what, who }), what);
}

/** The state sentence of an item and its headline. */
export function stateSaid(row: ItemRow, o: { question: Question | null; task: Task | null; runner: string | null; held?: string | null; locale?: string }): Said {
  return inLocale(o.locale, () => {
    switch (row.state) {
      case "idle":
        return row.goal === null
          ? said(t("Not started; begins when a maintainer gives a command."), t("Not started"))
          : said(t("Done for now; the next step starts when a maintainer gives a command."), t("Done for now"));
      case "working":
        if (o.task) return taskPhrase(o.task, o.runner, o.held ?? null);
        if (row.mergeStarted) {
          const head = short(row.mergeStarted.head);
          return said(t("Merging at {head}; ends when GitHub reports the merge.", { head }), t("Merging at {head}", { head }));
        }
        return said(t("Working; ends when the current step finishes."), t("Working"));
      case "waiting":
        return row.wait ? waitSaid(row.wait) : said(t("Waiting; ends when its condition clears."), t("Waiting"));
      case "asking":
        return o.question ? questionSaid(o.question) : said(t("Needs an answer; ends when a maintainer answers."), t("Needs an answer"));
      case "parked":
        return row.parked?.kind === "backlog"
          ? said(t("In the backlog (put there by {login}); ends when a maintainer starts it.", { login: row.parked.by }), t("In the backlog"))
          : said(t("On hold (held by {login}); ends when a maintainer says resume.", { login: row.parked?.by ?? "a maintainer" }), t("On hold"));
      case "merged":
        return said(t("Merged."), t("Merged"));
      case "closed":
        return said(t("Closed."), t("Closed"));
    }
  });
}

/** "Waiting for mira's Task Runner (offline since 11-23 14:02)". Names the thing and what ends it. */
export function waitLine(wait: Wait, locale?: string): string {
  return inLocale(locale, () => waitSaid(wait).line);
}

function waitSaid(wait: Wait): Said {
  switch (wait.kind) {
    case "ci": {
      const d = wait.detail;
      if (d.main) {
        const checks = d.main.checks.join(", ");
        return d.main.checks.length
          ? said(t("Waiting for {checks} to pass on the default branch; ends when it is green there.", { checks }), t("Waiting for {checks} to pass on the default branch", { checks: plain(checks) }))
          : said(t("Waiting for the default branch's failing checks to pass; ends when it is green there."), t("Waiting for the default branch's failing checks to pass"));
      }
      if (d.refused && d.required?.length) {
        if (d.required.length === 1) {
          const check = d.required[0]!;
          return said(t("Waiting for {check} to pass on the default branch: GitHub requires it to merge; ends when it is green there.", { check }),
            t("Waiting for {check} to pass on the default branch: GitHub requires it to merge", { check: plain(check) }));
        }
        const checks = d.required.join(", ");
        return said(t("Waiting for {checks} to pass on the default branch: GitHub requires them to merge; ends when they are green there.", { checks }),
          t("Waiting for {checks} to pass on the default branch: GitHub requires them to merge", { checks: plain(checks) }));
      }
      if (d.refused) return said(t("The merge found CI not ready ({reason}); ends when the PR's checks or the default branch's CI change.", { reason: oneLine(d.refused, 120) }), t("The merge found CI not ready"));
      if (d.batch !== undefined && d.reruns && !wait.ref.startsWith("queue:")) {
        return said(t("Rerunning batch {batch}'s failed CI once; ends when the rerun finishes.", { batch: d.batch }), t("Rerunning batch {batch}'s failed CI once", { batch: d.batch }));
      }
      const head = short(d.head);
      const subject = wait.ref.startsWith("queue:")
        ? said(t("Waiting for the merge queue to place it in a batch; ends when a batch takes it or it merges directly."), t("Waiting for the merge queue to place it in a batch"))
        : d.batch !== undefined
          ? d.total === 0
            ? said(t("Waiting for CI on batch {batch} to report; ends when the checks settle.", { batch: d.batch }), t("Waiting for CI on batch {batch} to report", { batch: d.batch }))
            : said(t("Waiting for CI on batch {batch} ({running} of {total} checks running); ends when the checks settle.", { batch: d.batch, running: d.running, total: d.total }), t("Waiting for CI on batch {batch}", { batch: d.batch }))
          : d.build
            ? said(t("Waiting for AutoCraft's build and test of {head} (the repo has no CI); ends when it finishes or the head changes.", { head }), t("Waiting for AutoCraft's build and test of {head}", { head }))
            : d.total === 0 && d.restart
              ? said(t("Waiting for CI on {head} to report after AutoCraft restarted its runs; ends when a check reports or the head changes.", { head }), t("Waiting for CI on {head} to report after AutoCraft restarted its runs", { head }))
              : d.total === 0
                ? said(t("Waiting for CI on {head} to report; ends when the checks settle or the head changes.", { head }), t("Waiting for CI on {head} to report", { head }))
                : said(t("Waiting for CI on {head} ({running} of {total} checks running); ends when the checks settle or the head changes.", { head, running: d.running, total: d.total }), t("Waiting for CI on {head}", { head }));
      return d.reruns ? said(`${subject.line} ${t("Rerun {n}.", { n: d.reruns })}`, subject.head) : subject;
    }
    case "runner": {
      const d = wait.detail;
      const login = d.login ?? (wait.ref.startsWith("login:") ? refTail(wait.ref) : null);
      const ends = t("ends when a runner claims the {task} task.", { task: d.task });
      const theirs = login ? t("Waiting for {login}'s Task Runner", { login }) : "";
      if (d.why === "offline" && login)
        return said(t("Waiting for {login}'s Task Runner (offline{since}); {ends}", { login, since: d.offlineSince ? t(" since {at}", { at: when(d.offlineSince) }) : "", ends }), theirs);
      if (d.why === "quota-held" && login) return said(t("Waiting for {login}'s Task Runner (holding back for its usage reserve); {ends}", { login, ends }), theirs);
      if (d.why === "login-refresh" && login) return said(t("Waiting for {login}'s Task Runner (waiting for its login to refresh); {ends}", { login, ends }), theirs);
      if (d.why === "not-ready" && login) return said(t("Waiting for {login}'s Task Runner (not ready to take work); {ends}", { login, ends }), theirs);
      if (d.why === "busy" && login) return said(t("Waiting for {login}'s Task Runner (all slots busy); {ends}", { login, ends }), theirs);
      if (d.why === "no-model" && login) return said(t("Waiting for {login}'s Task Runner (it offers no model this task needs); {ends}", { login, ends }), theirs);
      if (d.why === "manual-only" && login) return said(t("Waiting for {login}'s Task Runner (set to manual only); it ends when they allow this task or another runner claims it.", { login }), theirs);
      if (d.why === "not-opted-in" || !login) {
        const repo = wait.ref.startsWith("repo:") ? refTail(wait.ref) : null;
        if (d.why === "busy" && repo) return said(t("Waiting for a Task Runner opted in for {repo} (all slots busy); {ends}", { repo, ends }), t("Waiting for a Task Runner opted in for {repo}", { repo }));
        return repo
          ? said(t("Waiting for a Task Runner opted in for {repo}; {ends}", { repo, ends }), t("Waiting for a Task Runner opted in for {repo}", { repo }))
          : said(t("Waiting for a Task Runner that has opted in; {ends}", { ends }), t("Waiting for a Task Runner that has opted in"));
      }
      return said(t("Waiting for {login}'s Task Runner; {ends}", { login, ends }), theirs);
    }
    case "pod": {
      const repo = refTail(wait.ref);
      const env = wait.detail.unhealthy;
      if (env) return said(t("Waiting for the workspace environment {env}, whose health check fails; ends when it passes.", { env }), t("Waiting for the workspace environment {env}, whose health check fails", { env }));
      return said(t("Waiting for a {pool} pod for {repo}; ends when the pod is ready.", { pool: wait.detail.pool, repo }), t("Waiting for a {pool} pod for {repo}", { pool: wait.detail.pool, repo }));
    }
    case "github": {
      const d = wait.detail;
      switch (d.what) {
        case "mergeable": return d.reason
          ? said(t("Waiting for GitHub to report whether the PR can merge ({reason}); ends when it does, read every minute.", { reason: oneLine(d.reason, 120) }), t("Waiting for GitHub to report whether the PR can merge"))
          : said(t("Waiting for GitHub to report whether the PR can merge; ends when it does."), t("Waiting for GitHub to report whether the PR can merge"));
        case "refused": {
          // `subject` is the contract request of core-v2-gf7: which call GitHub refused. Without it the line names no call.
          const reason = d.reason ? ` (${oneLine(d.reason, 120)})` : "";
          switch ((d as { subject?: string }).subject) {
            case "merge": return said(t("GitHub refused the merge{reason}; ends when that rule clears.", { reason }), t("GitHub refused the merge"));
            case "fork-runs": return said(t("GitHub refused to approve the fork's CI runs{reason}; ends when the runs start or the head changes.", { reason }), t("GitHub refused to approve the fork's CI runs"));
            case "close": return said(t("GitHub refused to close the issue{reason}; ends when the issue is closed.", { reason }), t("GitHub refused to close the issue"));
          }
          return said(t("GitHub refused the request for this item{reason}; ends when that rule clears.", { reason }), t("GitHub refused the request for this item"));
        }
        case "rate-limit": return said(t("Waiting for GitHub's rate limit to reset; ends when requests are allowed again."), t("Waiting for GitHub's rate limit to reset"));
        case "budget": return said(t("Waiting for GitHub's write limit ({action}) to lift; ends when it does.", { action: wait.ref.startsWith("budget:") ? refTail(wait.ref) : "write" }), t("Waiting for GitHub's write limit to lift"));
        case "log": return said(t("Waiting for GitHub to provide the CI log; ends when it is readable."), t("Waiting for GitHub to provide the CI log"));
        case "changes-requested": {
          const reviewer = d.reviewer ?? t("A reviewer");
          return said(t("{reviewer} requested changes; ends when they approve or dismiss the review.", { reviewer }), t("{reviewer} requested changes", { reviewer }));
        }
        case "mirror": return said(t("Waiting for the mirror to catch up with GitHub; ends when the next sync arrives."), t("Waiting for the mirror to catch up with GitHub"));
        case "deps": return said(t("Waiting for the mirror to read the dependency pins of the head from GitHub; ends when they are read, or after {n} failed reads, when it goes on without them.", { n: DEPS_GIVE_UP_FAILS }), t("Waiting for the mirror to read the dependency pins of the head from GitHub"));
        case "upstream": {
          const other = d.item ? itemName(d.item) : refTail(wait.ref);
          const reason = d.reason ? ` (${oneLine(d.reason, 120)})` : "";
          return d.branch
            ? said(t("Waiting for the merge of {other} to reach {branch}{reason}; ends when it does. GitHub is re-read every {minutes} minutes.", { other, branch: d.branch, reason, minutes: UPSTREAM_POLL_MS / 60_000 }), t("Waiting for the merge of {other} to reach {branch}", { other, branch: d.branch }))
            : said(t("Waiting for GitHub to report on the upstream PR {other}{reason}; ends when it is merged or closed. GitHub is re-read every {minutes} minutes.", { other, reason, minutes: UPSTREAM_POLL_MS / 60_000 }), t("Waiting for GitHub to report on the upstream PR {other}", { other }));
        }
      }
      return said(t("Waiting for GitHub; ends when the data arrives."), t("Waiting for GitHub"));
    }
    case "author": {
      const d = wait.detail;
      const login = refTail(wait.ref);
      const what = d.what === "push" ? t("a push") : d.what === "reply" ? t("a reply") : t("the PR to be marked ready for review");
      return said(t("Waiting for {login} ({what}); ends when they push or comment.", { login, what }), t("Waiting for {login}", { login }));
    }
    case "item": {
      const d = wait.detail;
      const other = d.hidden ? t("a private repository's PR") : d.item ? itemName(d.item) : d.batch !== undefined ? t("batch {n}", { n: d.batch }) : refTail(wait.ref);
      switch (d.why) {
        case "implementation-pr": return said(t("Waiting for the implementation PR {other}; ends when it merges or closes.", { other }), t("Waiting for the implementation PR {other}", { other }));
        case "car-ahead": return said(t("Waiting for {other}, the car ahead in the batch; ends when it merges or leaves the batch.", { other }), t("Waiting for {other}, the car ahead in the batch", { other }));
        case "blocker": return said(t("Blocked by {other}; ends when it merges, closes or moves.", { other }), t("Blocked by {other}", { other }));
        case "upstream-pr": return said(t("Waiting for the upstream PR {other}; ends when it merges or closes.", { other }), t("Waiting for the upstream PR {other}", { other }));
        case "update-line": return said(t("Waiting for its turn in the update line behind {other}; ends when that update finishes.", { other }), t("Waiting for its turn in the update line behind {other}", { other }));
      }
      return said(t("Waiting for {other}; ends when it merges, closes or moves.", { other }), t("Waiting for {other}", { other }));
    }
    case "access": {
      const { login, write } = wait.detail;
      return said(t("Waiting for {login} to sign in so the {write} runs as them; ends when they sign in.", { login, write }), t("Waiting for {login} to sign in so the {write} runs as them", { login, write }));
    }
    case "paused": {
      if (wait.detail.by === "limit") {
        const action = refTail(wait.ref);
        return said(t("Paused by the daily {action} limit; ends at {until} or when the limit is raised.", { action, until: when((wait as { until: string }).until) }), t("Paused by the daily {action} limit", { action }));
      }
      if (wait.detail.by === "switch") {
        if (wait.ref === "switch:*") return said(t("Automatic work is switched off everywhere; ends when an operator switches it on."), t("Automatic work is switched off everywhere"));
        const repo = refTail(wait.ref);
        return said(t("Automatic work is switched off for {repo}; ends when a maintainer switches it on.", { repo }), t("Automatic work is switched off for {repo}", { repo }));
      }
      if (wait.detail.by === "breaker" && wait.ref.startsWith("breaker:merge:")) {
        const repo = wait.ref.slice("breaker:merge:".length);
        return said(t("Merges of {repo} are paused by a post-merge finding; ends when its follow-up issue is fixed, the pull request is reverted, or a maintainer resumes the merges.", { repo }), t("Merges of {repo} are paused by a post-merge finding", { repo }));
      }
      if (wait.detail.by === "breaker") {
        const step = refTail(wait.ref);
        return said(t("The {step} breaker is open; ends when a maintainer resumes it.", { step }), t("The {step} breaker is open", { step }));
      }
      return said(t("The outside-surge breaker is open; ends when an operator resumes it."), t("The outside-surge breaker is open"));
    }
    case "backoff": {
      const until = when(wait.until);
      if ("merge" in wait.detail) return said(t("The merge is tried again at {until} ({reason}).", { until, reason: wait.detail.merge }), t("The merge is tried again at {until}", { until }));
      const layer = wait.detail.layer ? t(" in the {layer} layer", { layer: wait.detail.layer }) : "";
      return said(t("Retrying after a failure{layer}; ends at {until}.", { layer, until }), t("Retrying after a failure{layer}", { layer }));
    }
    case "infra":
      return said(t("Waiting for the {layer} layer{error}; ends when its health check passes (checked hourly).", {
        layer: wait.detail.layer,
        error: wait.detail.error ? ` (${oneLine(wait.detail.error, 120)})` : "",
      }), t("Waiting for the {layer} layer", { layer: wait.detail.layer }));
  }
}

function cannotWhy(rule: string | null): string {
  switch (rule) {
    case "human-review": return t("A person must review this on GitHub");
    case "protected-file": return t("The fix needs a protected file only a person can change");
    case "too-large": return t("Too large to review automatically: a person reviews it");
    case "approver-access": return t("The approver no longer has access");
    case "base-not-default": return t("The PR's base is not the default branch");
    case "cannot-push": case "fork-workflows": return t("AutoCraft cannot push to the PR's branch");
    case "ci-silent": return t("No check ran at this head");
    default: return t("Only a person can do the next step");
  }
}

export function questionLine(question: Question, locale?: string): string {
  return inLocale(locale, () => questionSaid(question).line);
}

function questionSaid(question: Question): Said {
  const yes = commandsText(question.recommendation);
  const ends = t("ends when a maintainer answers.");
  const text = oneLine(question.text);
  const head = { text: plain(text), yes: plain(yes) };
  switch (question.kind) {
    case "recommendation":
      return said(t("Recommends {yes}: reply yes to run it, or say what to do instead; {ends}", { yes, ends }), t("Recommends {yes}: reply yes to run it, or say what to do instead", { yes: head.yes }));
    case "decision":
      return said(t("Needs a decision: {text} Recommended: {yes}; {ends}", { text, yes, ends }), t("Needs a decision: {text} Recommended: {yes}", head));
    case "author-work":
      return said(t("The author's new commits need a decision: {text} Recommended: {yes}; {ends}", { text, yes, ends }), t("The author's new commits need a decision: {text} Recommended: {yes}", head));
    case "failed-twice": {
      const task = question.cause.kind === "failed-twice" ? question.cause.task : "step";
      return said(t("The {task} step failed twice at this head: {text} Recommended: {yes}; {ends}", { task, text, yes, ends }), t("The {task} step failed twice at this head: {text} Recommended: {yes}", { task, ...head }));
    }
    case "cannot": {
      const why = cannotWhy(question.cause.kind === "cannot" ? question.cause.rule : null);
      return said(t("{why}: {text} Recommended: {yes}; {ends}", { why, text, yes, ends }), t("{why}: {text} Recommended: {yes}", { why, ...head }));
    }
  }
}

/** Whether a wait is past its bound (WAIT_TABLE.delayedAfter). */
export function delayed(wait: Wait, now: string, ciMedianMs: number | null): boolean {
  const bound = delayedAfter(wait);
  if (bound === null || bound === "follows-item") return false;
  const nowMs = Date.parse(now);
  if (bound === "until") {
    const until = "until" in wait && typeof wait.until === "string" ? Date.parse(wait.until) : NaN;
    return Number.isFinite(until) && nowMs >= until;
  }
  const elapsed = nowMs - Date.parse(wait.since);
  if (bound === "ci-median-x2") return ciMedianMs !== null && elapsed > 2 * ciMedianMs;
  return elapsed >= bound;
}
