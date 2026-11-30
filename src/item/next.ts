// next(facts): the one pure, total decision for an item (design 2.7 for a PR, 2.8 for an issue). Every path returns one of
// the five Next variants (I6); nothing here reads a clock other than `facts.now` or writes anything.
import {
  AUTO_RULE, autoRepinText, BUILD_CHECK_LOSSES, ciReportBoundMs, INFRA_RECHECK_MS, itemId, redMainCloseKey, refs, runsAs, triesKey,
  type Ask, type BuildCheck, type CiWait, type CannotRule, type Cause, type LinkRule, type FailingTest, type Facts, type IssueFacts, type ItemKey, type LiveTask, type Next, type Part, type Pause, type RepinFacts,
  type PausedWait, type PrFacts, type RunnerFacts, type Question, type QuestionOption, type Tries, type Wait, type WaitKind,
} from "./contract.ts";
import {
  HARNESS_KINDS, INFRA_FAILURES_MAX, WORK_TRIES_MAX, pushesOf,
  type HealthLayer, type InfraLayer, type Task, type TaskKind, type TaskScope, type TaskSpec, type TaskTrigger,
} from "../task/contract.ts";
import type { Command } from "../commands/contract.ts";
import { isBotLogin } from "../github/bots.ts";
import type { Effect } from "../effects/contract.ts";

/** The next step for any item: start a task, merge, one named wait, one question, or done (invariant I6). */
export function next(facts: Facts): Next {
  return pacedHold(facts, facts.kind === "pr" ? nextPr(facts) : nextIssue(facts));
}

/**
 * A wait whose own write (a fork-run approval, a close) GitHub's write budget or rate limit holds back waits on that limit
 * (design 5.1 `github`): it names the limit and when the write is tried again, and ends with `github-budget` once a held write
 * of the limit went through (src/effects/outbox.ts).
 */
function pacedHold(f: Facts, n: Next): Next {
  if (n.type !== "wait" || !f.paced?.length) return n;
  const held = f.paced.find((p) => n.effects.some((e) => e.key === p.key));
  if (!held) return n;
  const at = held.until.slice(11, 16);
  const reason = held.ref === "rate-limit" ? `GitHub's rate limit: retry at ${at} UTC` : `GitHub write budget: retry at ${at} UTC`;
  const wait: Wait = { kind: "github", ref: held.ref, since: since(f, "github", held.ref), detail: { what: held.ref === "rate-limit" ? "rate-limit" : "budget", reason } };
  return { type: "wait", wait, effects: n.effects, why: `${n.why}; ${reason}` };
}

// ---- checks a PR and an issue share (2.7 checks 2–6a; 2.8 check 2) -------------------------------------------------------

function common(f: Facts): Next | null {
  if (f.row.parked) return { type: "done", state: "parked", why: `Parked (${f.row.parked.kind}) by ${f.row.parked.by}` };
  if (f.question && f.question.state === "open" && causeHolds(f.question, f)) {
    return { type: "done", state: "asking", why: `Question ${f.question.id} (${f.question.kind}) is open and its cause holds` };
  }
  // Our push the mirror has not seen yet: every later check would read the head under it (a delta review of our own push
  // read backwards, a queued task or request seeded without it, green CI at the old head merging it without our fix). Only
  // running work goes on. The mirror's next read of the PR ends it: it shows our push, or a head still under it that check 8
  // reviews as the author's move.
  const lagging = f.kind === "pr" && aheadOfMirror(f);
  const live = lagging && !runningWork(f) ? null : liveDecision(f);
  if (live) return live;
  if (lagging) {
    return githubWait(f, { what: "mirror", reason: `Our push ${short(f.row.acceptedHead)} is not in the mirror yet` }, `The accepted head ${short(f.row.acceptedHead)} is ahead of the mirror's head ${short(f.github.head)}`);
  }
  // 5. The request waited behind a pushing task, which usually pushed: it starts from the current head, not the one it was
  // asked at, so the session seeds that tree and the gate's head lease holds.
  const request = f.row.requests[0];
  if (request) return startSpec(f, { ...request, headAtStart: headOf(f) }, `${request.requestedBy?.login ?? "A person"} asked for ${request.kind}`);
  if (!f.row.goal) {
    // An item with no goal has nothing else to wait on, so a queued chat holds it (idle has no live task, I5).
    const chat = queuedChat(f);
    if (chat) return liveTask(f, chat, false);
    // PRs on their way to a merge wait on this PR, which nobody started: it recommends review and merge to the repo's
    // maintainers, in the inbox of the dependants' starters and approvers (the one question an item with no goal asks, I5). A
    // draft is its author's to finish first.
    const needed = f.kind === "pr" && !f.github.draft ? f.links?.neededBy ?? [] : [];
    if (f.kind === "pr" && needed.length) return { type: "ask", ask: neededByAsk(f, needed), why: `${needed.map(itemId).join(", ")} wait on it; nobody started it` };
    return { type: "done", state: "idle", why: "No goal" };
  }
  const asked = f.row.authorAsk;
  if (asked && !(f.github.authorActiveAt && f.github.authorActiveAt > asked.at)) {
    const ref = refs.login(f.github.author);
    return wait({ kind: "author", ref, since: since(f, "author", ref), detail: { what: "reply", asked: asked.text, askedBy: asked.by.login } }, [], `${asked.by.login} asked the author; no push or comment since`);
  }
  return null;
}

/**
 * Check 4, in an order that keeps `working` exactly when a run is claimed or a merge call is in flight (I2): a claimed
 * pushing task; a queued pushing task the harness starts now (its run is inserted in the same step); a merge call in flight;
 * a claimed read-only task. Only then does a queued pushing task's wait show, and last the oldest queued read-only task's
 * hold. A read-only task runs beside a queued pushing one, which a Task Runner can still claim while the row is working.
 * A queued chat (a read-only `do`) decides nothing: it waits for its asker's runner, which may be offline for hours, and an
 * approved item goes on to merge while the answer arrives on its own.
 */
function liveDecision(f: Facts): Next | null {
  const { pushing, readOnly } = f.live;
  if (pushing?.claimed) return liveTask(f, pushing.task, true);
  if (pushing && queuedHold(pushing.task, f) === "harness") return liveTask(f, pushing.task, false);
  if (f.kind === "pr" && f.merge.inFlight) return { type: "done", state: "working", why: `Merge call in flight at ${short(f.merge.inFlight.head)}` };
  const claimed = readOnly.find((t) => t.claimed);
  if (claimed) return liveTask(f, claimed.task, true);
  if (pushing) return liveTask(f, pushing.task, false);
  const oldest = oldestQueued(readOnly.filter((t) => !isChat(t.task)));
  return oldest ? liveTask(f, oldest, false) : null;
}

const aheadOfMirror = (f: PrFacts): boolean => f.review.aheadOfMirror === true;

/** A claimed task or a merge call in flight: liveDecision gives working for it. */
const runningWork = (f: Facts): boolean =>
  !!f.live.pushing?.claimed || f.live.readOnly.some((t) => t.claimed) || (f.kind === "pr" && f.merge.inFlight !== null);

const isChat = (task: Task): boolean => task.kind === "do" && !task.pushes;

function queuedChat(f: Facts): Task | null {
  return oldestQueued(f.live.readOnly.filter((t) => !t.claimed && isChat(t.task)));
}

function oldestQueued(tasks: LiveTask[]): Task | null {
  const first = [...tasks].sort((a, b) => (a.task.createdAt === b.task.createdAt ? a.task.id - b.task.id : a.task.createdAt < b.task.createdAt ? -1 : 1))[0];
  return first?.task ?? null;
}

function liveTask(f: Facts, task: Task, claimed: boolean): Next {
  if (claimed) return { type: "done", state: "working", why: `Task ${task.id} (${task.kind}) is running` };
  const hold = queuedHold(task, f);
  const why = `Task ${task.id} (${task.kind}) is queued`;
  return hold === "harness" ? { type: "start-task", task: specOf(task), hold, why } : wait(hold, [], why);
}

// ---- a pull request (2.7) ------------------------------------------------------------------------------------------------

/** The trigger of the automatic autorepin next() starts: a `do` that routes as a fix-up (design 7.1). */
export const AUTOREPIN_TRIGGER: TaskTrigger = { preset: "autorepin", routeAs: "fix" };

/**
 * The red-main PR that carries no change has nothing to merge (design 4.4): once the default branch is green it is closed
 * (`closes`), until then it waits for the default branch. Null for any other PR.
 */
function noChange(f: PrFacts): { next: Next; closes: boolean } | null {
  const rm = f.redMain ? f.redMainChange : undefined;
  if (rm?.change !== "none") return null;
  const main = rm.main;
  if (main && !main.red) {
    const close: Effect = { item: f.item, as: null, key: redMainCloseKey(f.item, main.sha), kind: "close-red-main-pr", branch: rm.branch };
    return { closes: true, next: wait(mainWait(f, { sha: main.sha, checks: [] }), [close], `The red-main PR carries no change and the default branch is green at ${short(main.sha)}: it is closed`) };
  }
  const at = main?.sha ?? "";
  return { closes: false, next: wait(mainWait(f, { sha: at, checks: [] }), [], `The red-main PR carries no change; the default branch is red${at ? ` at ${short(at)}` : ""}`) };
}

/** Design 2.7: the first check that applies decides. */
export function nextPr(f: PrFacts): Next {
  const gh = f.github;
  // 1
  if (gh.state === "merged") return { type: "done", state: "merged", why: "GitHub says merged" };
  if (gh.state === "closed") return { type: "done", state: "closed", why: "GitHub says closed" };
  // 2–6a
  const shared = common(f);
  if (shared) return shared;
  // A red-main PR with no change is closed as soon as the default branch is green, before any other check.
  const empty = noChange(f);
  if (empty?.closes) return empty.next;
  const goal = f.row.goal;
  const head = gh.head;
  // 7
  if (gh.draft) {
    const ref = refs.login(gh.author);
    return wait({ kind: "author", ref, since: since(f, "author", ref), detail: { what: "ready" } }, [], "Draft: waits until marked ready");
  }
  // A PR AutoCraft cannot merge gets no model call: goal merge asks for the base before any review (a delta review of later
  // commits too) or fix.
  if (goal === "merge" && gh.base !== gh.defaultBranch) {
    return { type: "ask", ask: cannotAsk(f, "base-not-default", `The PR targets ${gh.base}, not the default branch ${gh.defaultBranch}. AutoCraft merges only into the default branch: change the base on GitHub.`, []), why: "The base is not the default branch" };
  }
  // The automatic rule merges no head that changes what a person looks at first (README, brand files, CI and build
  // configuration, third-party links): its intake checks the head it takes up, this every later one, before any model call.
  if (f.sensitive === "unread") return githubWait(f, { what: "mirror", reason: `The sensitive-content check could not read ${short(head)} yet` }, "The rule-approved head's sensitive-content check is not read yet");
  if (f.sensitive?.length) return { type: "ask", ask: sensitiveAsk(f, f.sensitive), why: `The automatic rule does not merge this head: ${f.sensitive.join("; ")}` };
  // 8. A head the author moved back under our push removed it: the delta review judges that like any other author move.
  if (!f.review.headAccepted) {
    const undone = f.review.ownPushUndone;
    const why = undone ? `The author removed AutoCraft's push ${short(undone)}: the head is back at ${short(head)}` : `Commits after the accepted head ${short(f.row.acceptedHead)}`;
    return start(f, "review", "delta", { from: f.row.acceptedHead ?? undefined }, why);
  }
  // 9. A red-main PR's only code is AutoCraft's own gated pushes: its first task is ci-fix (design 3.3), not a review.
  const fullDue = goal === "review" || (goal === "merge" && f.row.fullReview);
  if (fullDue && !f.review.fullCovered && !f.redMain) return start(f, "review", "full", {}, "No full review covers an accepted head");
  // 10. Asked only once no part is planned: an answer such as `fix 1` keeps goal review, and its parts are made first (12).
  const planned = f.row.parts.filter((p) => p.state === "planned").map((p) => p.n);
  if (goal === "review" && f.review.reviewDone && !planned.length) return authorRoute(f) ?? { type: "ask", ask: recommendationAsk(f), why: "The review is done" };
  // 11
  if (goal === "merge" && !f.row.fullReview && !f.review.finalCovered && !f.redMain) {
    return start(f, "review", "final", {}, "Approved without a full review; no check covers the head's code");
  }
  // 12
  if (planned.length) return start(f, "fix", null, { parts: planned }, `Parts ${planned.join(", ")} are planned and not fixed`);
  // Goal review never reaches the merge checks: once its work is made it comes back with one recommendation.
  if (goal !== "merge") return { type: "ask", ask: recommendationAsk(f), why: "The planned work is made" };
  // A PR that needs another item first (a pin on a PR of a tracked repo, or its text) is reviewed and fixed like any other, then
  // waits here before the merge steps, and is repinned once that PR merged.
  const linked = linkNext(f);
  if (linked) return linked;
  // 13. The PR's landing (PrFacts.landing) decides where the merge of the default branch goes. On the branch: `update`, and
  // `conflict` once git cannot merge cleanly. On AutoCraft's side (the branch cannot take that merge from AutoCraft): the conflict
  // is resolved there and a merge batch merges the head with the resolved tree (`ownSideConflict`); only when that fails is the
  // author asked.
  const ownSide = f.landing.to === "own-side";
  const resolved = resolutionHolds(f);
  if (f.merge.mergeable === "conflicting" && !resolved) {
    if (ownSide) return ownSideConflict(f);
    if ((f.tries.update?.work ?? 0) > 0) return start(f, "conflict", null, {}, "The default branch does not merge cleanly");
    return start(f, "update", null, {}, "The branch conflicts with the default branch");
  }
  const ci = f.ci;
  // A landing on AutoCraft's side means the PR's own CI tested a default branch the branch cannot take, so a merge batch tests
  // the PR on the current one instead (19). Its own red CI starts no CI fix; a failure in the batch does (18a). A PR whose
  // conflict was resolved on AutoCraft's side has no CI of its own that says anything (GitHub runs none on a conflicting PR):
  // only the batch's does.
  const own = resolved ? null : ownCi(f, ownSide);
  if (own) return own;
  // 18a. The PR's own CI passes, but it failed alone in a batch on the default branch at this head: the batch's failures are
  // its to fix. It ends with a new head; a ci-fix that finds the failure is not the PR's, or a person's yes on its failed-twice
  // question, sets the batch aside (reduce.ts); and after a ci-fix, the default branch moving past the batch's base (facts).
  const alone = f.merge.failedAlone;
  if (alone && !f.merge.batch) {
    const checks = [...new Set(alone.failing.flatMap((t) => (t.check ? [t.check] : [])))];
    const trigger: TaskTrigger = {
      failingChecks: checks, failingTests: alone.failing.map((t) => t.id), failedBatch: { id: alone.batch, summary: alone.summary },
      ...(alone.commit ? { ciAt: alone.commit } : {}), ...(f.redMain ? { redMain: true as const } : {}),
    };
    return start(f, "ci-fix", null, trigger, `Failed alone in merge batch ${alone.batch}`);
  }
  // 18b. A red-main PR merges only a change. One with none waits for the default branch: its green head closes the PR.
  if (f.redMain) {
    const rm = f.redMainChange;
    if (!rm || rm.change === "unread") return githubWait(f, { what: "mirror", head, reason: `Whether ${short(head)} changes anything is not read yet` }, "The red-main PR's change is not read yet");
    if (empty) return empty.next;
  }
  // CI is green, or red with no new failures. A rule only a person can satisfy refuses a batched merge as well as a direct
  // one, so check 22 and the approver's access come before the queue.
  const as = runsAs(f.row);
  if (as && !f.merge.approverCanWrite) {
    return { type: "ask", ask: cannotAsk(f, "approver-access", `${as} no longer has write access to ${f.item.repo}. A yes approves the merge in your name.`, [{ word: "merge", fullReview: f.row.fullReview }]), why: "The approver lost write access" };
  }
  if (f.merge.humanRule) {
    // A yes on a refusal only a person can clear says it is cleared: the merge is tried again (reduce.ts answer).
    const again: Command[] = f.merge.humanRule === "human-review" ? [{ word: "merge", fullReview: f.row.fullReview }] : [];
    return { type: "ask", ask: cannotAsk(f, f.merge.humanRule, humanRuleText(f.merge.humanRule, f.merge.refused?.reason), again), why: `A rule only a person can satisfy: ${f.merge.humanRule}` };
  }
  const paused = f.paused.merge;
  if (paused) return wait(pausedWait(f, paused), [], `Merging is paused by ${paused.ref}`);
  // A head whose pins on tracked repos are not read yet may pin an open PR: it merges only once they are (src/deps/links.ts).
  // Past the bound of failed reads it goes on: CI built the pins the head holds (depsGaveUp, noted in the history).
  if (f.links?.depsUnread) return githubWait(f, { what: "deps", head, reason: `The dependency pins at ${short(head)} are not read yet` }, "The head's dependency manifests are not read yet");
  // 19. A merge refused because the PR is behind a default branch that must be up to date, or because its CI ran on an older
  // default branch, goes to the next batch at once: the live read outran the mirror's default-branch head the freshness rule reads.
  const batch = f.merge.batch;
  const refused = f.merge.refused;
  const staleNow = !!refused?.stale;
  if (ci.fresh === "unknown" && !batch && !staleNow && !ownSide) return githubWait(f, { what: "mirror", reason: "CI freshness cannot be read yet" }, "CI freshness is unknown");
  if (ci.fresh === false || batch || staleNow || ownSide) {
    const why = batch ? `In batch ${batch.id}` : resolved ? "The conflict is resolved on AutoCraft's side: the next batch merges the head with it"
      : staleNow ? `The merge was refused (${refused!.reason}): the next batch`
      : ownSide ? "The branch cannot take the default branch's merge from AutoCraft: the next batch" : "CI is green and stale: the next batch";
    return { type: "merge", mode: "batch", head, hold: mergeHold(f, "batch"), why };
  }
  // 20. A refusal with a time (GitHub or the network failed, or the reason says nothing yet) is tried again then; any other
  // waits for the event that clears it. A CI refusal ends on the PR's next checks or on the default branch's CI event.
  if (refused && !refused.missingToken) {
    if (refused.main !== undefined && refused.retryAt === undefined) {
      const ref = refs.main(f.item.repo);
      return wait({ kind: "ci", ref, since: since(f, "ci", ref), detail: { head, running: ci.running, total: ci.total, refused: refused.reason, ...(refused.required?.length ? { required: refused.required } : {}) } }, [],
        refused.required?.length ? `GitHub requires ${refused.required.join(", ")}, red on the default branch` : `The merge found CI not ready: ${refused.reason}`);
    }
    if (refused.retryAt === undefined) return githubWait(f, { what: "refused", subject: "merge", reason: refused.reason }, `GitHub refused the merge: ${refused.reason}`);
    if (f.now < refused.retryAt) {
      const ref = refs.item(f.item);
      return wait({ kind: "backoff", ref, since: since(f, "backoff", ref), until: refused.retryAt, detail: { merge: refused.reason } }, [], `The merge is tried again at ${refused.retryAt}: ${refused.reason}`);
    }
  }
  if (f.merge.mergeable !== "mergeable") {
    // GitHub did not compute the state when asked (src/merge/mergeable.ts): an update of the branch gives it a new head to compute, once.
    if (f.merge.mergeableStuck && f.merge.mergeable === "unknown") {
      if (workTries(f.tries.update) === 0) return start(f, "update", null, {}, "GitHub did not compute the mergeable state when asked: the branch is updated for a new head");
      return githubWait(f, { what: "mergeable", reason: "GitHub did not compute it when asked, nor after the branch update" }, "GitHub still does not say mergeable");
    }
    return githubWait(f, { what: "mergeable" }, "GitHub does not yet say mergeable");
  }
  // 21
  if (as && (!f.merge.approverToken || refused?.missingToken)) {
    const ref = refs.login(as);
    return wait({ kind: "access", ref, since: since(f, "access", ref), detail: { login: as, write: "merge" } }, [], `The merge runs as ${as}, whose token is missing`);
  }
  // 23
  return { type: "merge", mode: "direct", head, hold: mergeHold(f, "direct"), why: "CI is green and fresh" };
}

/** Checks 14–18: the PR's own CI at its head. `ownSide`: a merge batch tests the PR instead (19), so its own red CI gets no fix. */
function ownCi(f: PrFacts, ownSide: boolean): Next | null {
  const ci = f.ci;
  const head = f.github.head;
  // 14
  if (ci.forkRunsAwaiting) {
    if (ci.forkApprovalRefused) return githubWait(f, { what: "refused", subject: "fork-runs", reason: ci.forkApprovalRefused.reason }, "GitHub refused the fork-run approval at this head");
    if (ci.touchesWorkflows) return githubWait(f, { what: "refused", subject: "fork-runs", reason: "Commits change workflow files: a person approves the fork runs on GitHub" }, "Fork runs wait; commits touch .github/");
    const approve: Effect = { item: f.item, as: runsAs(f.row), key: `approve-runs:${itemId(f.item)}:${head}`, kind: "approve-runs", head };
    return wait(ciWait(f), [approve], "Fork runs wait for approval at an accepted head");
  }
  // 15. A repo with no CI: AutoCraft's build and test is the head's check (design Q5), when the head has the build it runs.
  if (ci.build?.state === "unread") return githubWait(f, { what: "mirror", head, reason: `Whether ${short(head)} has a build AutoCraft runs is not read yet` }, "The repo has no CI and the head's build is not read yet");
  if (ci.build?.state === "none") return requestBuild(f, ci.build);
  if (ci.state === "pending" || ci.state === "unreported") {
    if (ci.total === 0 && !ci.build) return unreported(f);
    return wait(ciWait(f, ci.rerunsAtHead || undefined), [], ci.build ? `AutoCraft builds and tests ${short(head)}` : `CI at ${short(head)} is ${ci.state}`);
  }
  // GitHub marks CI red when one job fails, while others still run: it serves no log of a run in progress and refuses to rerun it,
  // so the comparison, a rerun and a CI fix wait until every check at the head ended (the checks' results end the wait).
  if (ci.state === "red" && ci.running > 0) return wait(ciWait(f, ci.rerunsAtHead || undefined), [], `CI at ${short(head)} failed in ${ci.failingChecks.join(", ") || "a check"}; ${ci.running} of ${ci.total} checks still run`);
  if (ci.state === "red") {
    // 16. A red-main PR's targets count as red: it exists to fix them.
    const targetsFail = f.redMain ? ci.failing.some((t) => isTarget(t, f.redMain ?? [])) : false;
    const batchDecides = ownSide && !ci.onDefault && !targetsFail;
    if (!(ci.noNewFailures === true && !targetsFail) && !batchDecides) {
      // 17
      // A rerun the mirror has not seen yet reads as pending (15), so the failure counted here is the newest one.
      if (ci.transient && ci.rerunsAtHead < 2 && ci.failingRunIds.length > 0) {
        const reruns = ci.rerunsAtHead + 1;
        const rerun: Effect = { item: f.item, as: null, key: `rerun-failed:${itemId(f.item)}:${head}:${reruns}`, kind: "rerun-failed", head, runIds: ci.failingRunIds };
        return wait(ciWait(f, reruns), [rerun], "CI failed transiently: rerun the failed jobs");
      }
      // Failed tests nothing in the log ties to the PR's changes look flaky: the failed jobs are rerun once before a CI fix.
      if (ci.flakyTests?.length && ci.rerunsAtHead === 0 && ci.failingRunIds.length > 0) {
        const rerun: Effect = { item: f.item, as: null, key: `rerun-failed:${itemId(f.item)}:${head}:1`, kind: "rerun-failed", head, runIds: ci.failingRunIds };
        const shown = ci.flakyTests.slice(0, 3).join(", ") + (ci.flakyTests.length > 3 ? ", …" : "");
        return wait(ciWait(f, 1), [rerun], `The failing tests (${shown}) are outside the PR's changes: rerun the failed jobs once`);
      }
      // Whether the failures are new is unknown while a log is unread (design 4.3).
      if (ci.noNewFailures === "unknown" && !targetsFail) return githubWait(f, { what: "log", reason: ci.failingChecks.join(", ") || undefined }, "A failing check's log is not read yet");
      // The failures came in with the default branch, which is green again: merging it clears them (once per head; an
      // update that finds the branch already holding it leaves them to ci-fix).
      if (ci.fromDefault && workTries(f.tries.update) === 0) {
        return start(f, "update", null, {}, `CI is red with failures of the default branch at ${short(ci.fromDefault)}, which is green again`);
      }
      // The failures are the default branch's, which is still red: no CI fix of this PR clears them (its red-main PR does).
      if (ci.onDefault) return wait(mainWait(f, ci.onDefault), [], `CI is red with failures of the default branch, red at ${short(ci.onDefault.sha)}`);
      // 18
      return start(f, "ci-fix", null, {
        failingChecks: ci.failingChecks, failingTests: ci.failing.map((t) => t.id),
        ...(ci.fromDefault ? { fromDefault: ci.fromDefault } : {}), ...(f.redMain ? { redMain: true as const } : {}),
        ...(ci.build?.state === "failed" && ci.build.taskId !== null ? { buildTask: ci.build.taskId } : {}),
      }, `CI is red: ${ci.failingChecks.join(", ") || "failing checks"}`);
    }
  }
  return null;
}

// ---- an issue (2.8) ------------------------------------------------------------------------------------------------------

/** Design 2.8. Goal `merge` on an issue reads as implement (an approval on an issue is implement and merge). */
export function nextIssue(f: IssueFacts): Next {
  // 1
  if (f.github.state === "closed") return { type: "done", state: "closed", why: "GitHub says closed" };
  // 2
  const shared = common(f);
  if (shared) return shared;
  // 3
  if (f.row.goal === "review") {
    if (f.reviewDone) return { type: "ask", ask: issueRecommendationAsk(f), why: "The issue review is done" };
    return start(f, "review", "issue", {}, "Goal review: the issue is reviewed");
  }
  const pr = f.implementationPr;
  // 4
  if (!pr) return start(f, "implement", null, {}, "Goal implement, no implementation PR");
  const prKey: ItemKey = { repo: f.item.repo, number: pr.number };
  // 5
  if (pr.state === "open") {
    const ref = itemId(prKey);
    return wait({ kind: "item", ref, since: since(f, "item", ref), detail: { item: prKey, why: "implementation-pr" } }, [], `Implementation PR #${pr.number} is open`);
  }
  // The PR merged and GitHub left the issue open: close it, and wait for the mirror to say so. Once the close failed for
  // good the item waits on GitHub with the reason and sends nothing again; it ends when the issue is closed.
  if (pr.state === "merged") {
    const refused = f.closeRefused;
    if (refused) return githubWait(f, { what: "refused", subject: "close", reason: refused.reason }, `GitHub refused to close the issue after #${pr.number} merged`);
    const close: Effect = { item: f.item, as: runsAs(f.row), key: implementedCloseKey(f.item, pr.number), kind: "close", reason: "completed", comment: `Implemented in #${pr.number}.` };
    return wait(githubHold(f, { what: "mirror", reason: `Closing after #${pr.number} merged` }), [close], `Implementation PR #${pr.number} merged`);
  }
  // 6
  const again: Command = { word: "implement", thenMerge: f.row.approved !== null };
  return {
    type: "ask",
    ask: {
      kind: "recommendation",
      text: `PR #${pr.number} was closed. Implement again?`,
      recommendation: [again],
      options: [{ label: "Implement again", commands: [again] }, { label: "Backlog", commands: [{ word: "backlog" }] }, { label: "Close", commands: [{ word: "close" }] }],
      cause: recommendationCause(null, null, pr.number),
    },
    why: `Implementation PR #${pr.number} was closed without a merge`,
  };
}

/** The key of the close effect after an issue's implementation PR merged; facts read its final failure by it. */
export function implementedCloseKey(item: ItemKey, pr: number): string {
  return `close:${itemId(item)}:implemented:${pr}`;
}


// ---- holds ---------------------------------------------------------------------------------------------------------------

/** The layers a task needs healthy: a harness kind runs no model call; every kind runs in a workspace pod (design 3.1). */
function layersOf(kind: TaskKind): InfraLayer[] {
  return HARNESS_KINDS.includes(kind) ? ["cluster", "pod", "workspace", "github"] : ["cluster", "pod", "workspace", "runner", "call"];
}

/**
 * The one computation of what holds a queued task until a run is claimed (check 4 for a live task, start-task's `hold` for
 * a new one); facts only supply its inputs. In order: a pause covering the kind (`paused`); infra failures past the last
 * retry, or the layer unhealthy (`infra`); `task.notBefore` ahead (`backoff`); an autorepin's upstream pull request still
 * open (`item`); no pod of the pool the task needs (`pod`);
 * otherwise `runner` (the requester's own runner for a person's task, else the item's route), until a runner claims it.
 * `"harness"` for a harness kind (HARNESS_KINDS) that nothing holds: the reducer claims it at once. Pure.
 *
 * Past the last infra retry the task waits `infra` while the failing layer is unhealthy, and, when its health check finds
 * nothing wrong, until INFRA_RECHECK_MS after the last failure or until new code is deployed; then it is tried again. A last end
 * on AutoCraft's own fault (Tries.lastFault) waits `infra` on `harness` at once while it stands, which only new code (a deploy) clears.
 */
export function queuedHold(task: Task | TaskSpec, facts: Facts): Wait | "harness" {
  const f = facts;
  const id = "id" in task ? task.id : task.taskId;
  const key = triesKey({ kind: task.kind, id });
  const tries: Tries | undefined = key ? f.tries[key] : undefined;
  // paused: the switches and the surge breaker pause only automatic work, never a task a person asked for (owner, 11-28).
  const pause = f.paused[task.kind];
  const asked = !!task.requestedBy && task.requestedBy.login !== AUTO_RULE;
  if (pause && !(asked && (pause.by === "switch" || pause.by === "surge"))) return pausedWait(f, pause);
  // infra. AutoCraft's own fault has no backoff series: the task waits until a deploy releases it.
  const failures = Math.max("infraFailures" in task ? task.infraFailures : 0, tries?.infra ?? 0);
  if (tries?.lastFault) {
    if (f.infra.harness) return infraWait(f, "harness", id, "AutoCraft's own fault; a deploy re-checks it");
  } else if (failures >= INFRA_FAILURES_MAX) {
    const layer = tries?.lastLayer ?? "runner";
    // New code deployed since the last failure tries again at once: the failure may have been its own (owner unknown, a ref it
    // could not fetch). Its tries under the old code still do not count.
    const newCode = tries?.lastEndedAt !== undefined && f.released !== undefined && f.released > tries.lastEndedAt;
    const recent = tries?.lastEndedAt && !newCode ? Date.parse(f.now) - Date.parse(tries.lastEndedAt) < INFRA_RECHECK_MS && !readySince(f, layer, tries.lastEndedAt) : false;
    if (f.infra[layer] || recent) return infraWait(f, layer, id, f.infra[layer] ? "Its health check fails" : `${failures} infra failures at this head`);
  }
  const unhealthy = layersOf(task.kind).find((l) => f.infra[l]);
  if (unhealthy) return infraWait(f, unhealthy, id, "Its health check fails");
  // backoff
  if ("notBefore" in task && task.notBefore && task.notBefore > f.now) {
    const ref = refs.task(task.id);
    return { kind: "backoff", ref, since: since(f, "backoff", ref), until: task.notBefore, detail: { taskId: task.id, infraFailures: task.infraFailures, layer: tries?.lastLayer } };
  }
  // item: an autorepin waits on its open upstream pull request until it merges or closes; github: on what only GitHub can say,
  // the merge reaching its `via` branch or an upstream the mirror does not have, read by the registered poll (design 7.1).
  const upstream = repinUpstream(task, f);
  if (upstream?.waits) {
    if (upstream.on === "github") {
      const ref = refs.item(upstream.item);
      return { kind: "github", ref, since: since(f, "github", ref), detail: { what: "upstream", item: upstream.item, reason: upstream.waits, ...(upstream.via ? { branch: upstream.via } : {}) } };
    }
    const ref = itemId(upstream.item);
    return { kind: "item", ref, since: since(f, "item", ref), detail: { item: upstream.item, why: "upstream-pr" } };
  }
  // pod: no usable session environment at all is a misconfiguration (infra), not a pod without room.
  if (f.pods.misconfigured) return infraWait(f, "workspace", id, f.pods.misconfigured);
  // A read-only task leaves one slot free for pushing tasks; the workspace that frees a slot re-checks both (capacity-freed).
  if (!(task.pushes ? f.pods.workspace : f.pods.readOnly ?? f.pods.workspace)) {
    const ref = refs.pool("workspace", f.item.repo);
    return { kind: "pod", ref, since: since(f, "pod", ref), detail: { pool: "workspace", ...(f.pods.unhealthy ? { unhealthy: f.pods.unhealthy } : {}) } };
  }
  if (HARNESS_KINDS.includes(task.kind)) return "harness";
  // runner: a person's task goes to their own runner first (a `do` task only there, or a question on another user's Interactive
  // slots, which ownRunners counts); any other then to the approver's or
  // starter's, then to opted-in runners (src/runner/core-route.ts pickRunner). The wait names the runner tried first that can
  // take it now, else the person's own.
  const { own, route, first } = taskRoute(task, f);
  const ref = first ? refs.login(first) : refs.repo(f.item.repo);
  return {
    kind: "runner", ref, since: since(f, "runner", ref),
    detail: { task: task.kind, taskId: id, login: first ?? undefined, offlineSince: route?.offlineSince, why: route ? route.why : own ? "offline" : "not-opted-in" },
  };
}

/**
 * The runner route a task waits on (the `runner` wait of queuedHold): a person's task goes to their own runner first, a `do`
 * task only there (or, for their question, another user's Interactive slots, which ownRunner counts); any other then to the
 * item's route. `first` is the login tried first that can take it now, else the person's own. request() refuses a `do` by it
 * on a surface whose sender waits for the outcome. Pure.
 */
export function taskRoute(task: Pick<Task, "kind" | "requestedBy">, f: Pick<Facts, "ownRunners" | "runner">): { own: string | undefined; route: RunnerFacts | undefined; first: string | null } {
  const own = task.requestedBy && task.requestedBy.login !== AUTO_RULE ? task.requestedBy.login : undefined;
  const mine = own ? f.ownRunners[own] : undefined;
  const fallback = own && task.kind === "do" ? undefined : f.runner[task.kind];
  const route = own && (mine?.ready || !fallback?.ready) ? mine : fallback;
  return { own, route, first: route === mine && own ? own : route?.first ?? null };
}

function repinUpstream(task: Task | TaskSpec, f: Facts): RepinFacts | undefined {
  if (task.kind !== "do" || task.trigger.preset !== "autorepin" || !task.trigger.upstream) return undefined;
  return f.repins[itemId(task.trigger.upstream)];
}

/**
 * What a queued merge waits on until the adapter reports `merge-started`: `direct` → `github` on `item:<repo>#<n>` (what
 * `mergeable`); `batch` → `ci` on `batch:<id>` once the queue placed it (MergeFacts.batch: its checks, and its one rerun
 * once made), else on `queue:<repo>`; a car behind another waits `item` on the item ahead (design 4.2). Pure.
 */
export function mergeHold(facts: PrFacts, mode: "direct" | "batch"): Wait {
  const f = facts;
  if (mode === "direct") return githubHold(f, { what: "mergeable" });
  const batch = f.merge.batch;
  if (batch && f.merge.behind) {
    const ref = itemId(f.merge.behind);
    return { kind: "item", ref, since: since(f, "item", ref), detail: { item: f.merge.behind, batch: batch.id, why: "car-ahead" } };
  }
  const ref = batch ? refs.batch(batch.id) : refs.queue(f.item.repo);
  const ci = batch?.ci;
  return {
    kind: "ci", ref, since: since(f, "ci", ref),
    detail: { head: f.github.head, running: ci?.running ?? 0, total: ci?.total ?? 0, batch: batch?.id, ...(batch?.rerun ? { reruns: 1 } : {}) },
  };
}

// ---- question causes (6.2) -----------------------------------------------------------------------------------------------

/** Whether an open question's cause still holds at these facts (check 3); a question whose cause is gone is withdrawn. */
export function causeHolds(question: Question, facts: Facts): boolean {
  if (question.state !== "open") return false;
  const f = facts;
  const c = question.cause;
  // Any cause is gone once someone else pushed past the head it was asked at.
  if (f.kind === "pr" && c.head && f.github.head !== c.head && !f.review.headAccepted) return false;
  switch (c.kind) {
    case "recommendation": {
      // Until someone starts the PR, or the PRs that wait on it change: none left ends it, another set asks again with its
      // names and people.
      if (c.neededBy) return !f.row.goal && f.kind === "pr" && !f.github.draft && sameSet(c.neededBy, (f.links?.neededBy ?? []).map(itemId));
      if (!f.row.goal) return false;
      if (c.pr !== undefined) return f.kind === "issue" && f.implementationPr?.number === c.pr && f.implementationPr.state === "closed";
      // A newer review replaces the recommendation it asked.
      const latest = f.kind === "pr" ? f.review.lastReviewTaskId : f.review?.taskId ?? null;
      return latest === null || c.taskId === null || latest <= c.taskId;
    }
    case "decision":
      switch (c.rule) {
        // Until a push changes what the head waits on, an ignore drops it, or the item it waited on is reopened.
        case "upstream-closed": return (f.links?.waitsOn ?? []).some((l) => l.state === "closed" && itemId(l.item) === c.detail);
        // Until a link of the chain is gone (a push, an ignore, an item of it merged, closed or parked), or another PR of it asks.
        case "dependency-cycle": return !!f.links?.cycle?.asks;
        default: return true;
      }
    case "author-work":
      return f.kind === "pr" && !f.review.headAccepted && f.github.head === c.head;
    case "failed-twice": {
      const key = triesKey({ kind: c.task, taskId: c.taskId });
      return workTries(key ? f.tries[key] : undefined) >= WORK_TRIES_MAX && triggerHolds(f, c.task);
    }
    case "cannot":
      if (f.kind === "issue") return c.rule === "protected-file";
      switch (c.rule) {
        case "approver-access": return runsAs(f.row) !== null && !f.merge.approverCanWrite;
        case "base-not-default": return f.github.base !== f.github.defaultBranch;
        case "human-review": return f.merge.humanRule === "human-review";
        // A new head withdraws it (the check above), and the review of that head reads its size again.
        case "protected-file": case "too-large": return true;
        // Until the head moves, the author's fork now allows the edits the refusal named, or the tries were reset after it
        // was asked (permissions-granted: the app's permissions changed, so the push is tried again).
        case "cannot-push": return f.github.head === c.head && !(f.github.maintainerCanModify && /does not allow edits by maintainers/.test(c.detail ?? ""))
          && !(f.row.triesSince !== null && f.row.triesSince > question.askedAt);
        // Until the head moves, or the tries were reset after it was asked.
        case "fork-workflows": return f.github.head === c.head && !(f.row.triesSince !== null && f.row.triesSince > question.askedAt);
        // Until a check reports at the head (or AutoCraft's own build takes its place), or the head moves.
        case "ci-silent": return f.github.head === c.head && f.ci.total === 0 && !f.ci.build && (f.ci.state === "pending" || f.ci.state === "unreported");
      }
  }
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");

/** How a question or wait on `f` names another item: by name, unless its repo is hidden from `f`'s viewers (LinkFacts.hidden). */
function otherName(f: Facts, k: ItemKey): string {
  return f.links?.hidden?.includes(k.repo) ? "a private repository's PR" : itemId(k);
}

/**
 * The relations a PR on its way to a merge waits on (LinkFacts.waitsOn), first match: an item closed without a merge asks the
 * PR's maintainers for a decision (only a person can say what replaces it); a chain of waits that comes back to the PR asks
 * them which link to drop, on the first PR of the chain by repo and number (LinkFacts.cycle.asks), while the others wait on
 * their links; an open item is waited on until it merges or closes; a merged PR the current head pins a commit or branch of
 * is repinned to its merge commit by an autorepin (design 7.1), once per upstream: after it, the head no longer pins that PR
 * (the link goes at the next read), or the pin stays as it is and the normal flow goes on. An item the mirror does not have
 * holds nothing. Null when nothing applies.
 */
function linkNext(f: PrFacts): Next | null {
  const links = f.links?.waitsOn ?? [];
  const closed = links.find((l) => l.state === "closed");
  if (closed) {
    const ref = otherName(f, closed.item);
    const text = closed.source === "manifest"
      ? `This PR pins ${ref}, which was closed without merging. Repin it to a merged commit, or say how to go on.`
      : `This PR says it depends on ${ref}, which was closed without merging. Say how to go on.`;
    const ask = linkAsk(f, "upstream-closed", text, [{ word: "ask-author" }], itemId(closed.item));
    const goOn: QuestionOption[] = [{ label: closed.source === "body" ? "Go on without it" : "Go on with the pin as it is", commands: [{ word: "ignore", target: itemId(closed.item) }] }];
    return { type: "ask", ask: { ...ask, options: [{ label: "Ask the author", commands: [{ word: "ask-author" }] }, ...goOn, { label: "Hold", commands: [{ word: "hold" }] }, { label: "Close", commands: [{ word: "close" }] }] }, why: `${itemId(closed.item)} was closed without merging` };
  }
  const open = links.filter((l) => l.state === "open");
  const cycle = f.links?.cycle;
  if (open.length && cycle?.asks) {
    const chain = [...cycle.chain, f.item].map((k) => (itemId(k) === itemId(f.item) ? "this PR" : otherName(f, k))).join(" → ");
    const text = `This PR and the PRs it depends on wait on each other: ${chain}. Drop one of these dependencies (repin, or edit the text), or say how to go on.`;
    const drop = open.filter((l) => cycle.chain.some((k) => itemId(k) === itemId(l.item)));
    const goOn: QuestionOption[] = drop.map((l) => ({
      label: l.source === "body" ? `Go on without ${otherName(f, l.item)}` : `Go on with the pin on ${otherName(f, l.item)} as it is`,
      commands: [{ word: "ignore", target: itemId(l.item) }],
    }));
    const ask = linkAsk(f, "dependency-cycle", text, [{ word: "ask-author" }], cycle.chain.map(itemId).join(" "));
    return { type: "ask", ask: { ...ask, options: [...goOn, { label: "Ask the author", commands: [{ word: "ask-author" }] }, { label: "Hold", commands: [{ word: "hold" }] }] }, why: `A cycle of waits: ${cycle.chain.map(itemId).join(" → ")}` };
  }
  const first = open[0];
  if (first) {
    const ref = itemId(first.item);
    const how = first.source === "manifest" ? `the head pins ${first.pin && /^[0-9a-f]{40}$/.test(first.pin) ? short(first.pin) : first.pin ?? "it"}` : "its text depends on it";
    const hidden = f.links?.hidden?.includes(first.item.repo) ? { hidden: true as const } : {};
    return wait({ kind: "item", ref, since: since(f, "item", ref), detail: { item: first.item, why: "upstream-pr", ...hidden } }, [], `${ref} is open: ${how}`);
  }
  const repin = links.find((l) => l.state === "merged" && l.source === "manifest" && l.atHead && !l.repinRan);
  if (repin) {
    const spec: TaskSpec = {
      item: f.item, kind: "do", scope: "push", pushes: pushesOf("do", "push"), instruction: autoRepinText(repin.item),
      trigger: { ...AUTOREPIN_TRIGGER, upstream: repin.item }, requestedBy: null, headAtStart: f.github.head,
    };
    return startSpec(f, spec, `${itemId(repin.item)} merged: repin to its merge commit`);
  }
  return null;
}

/** A decision about the PR's dependency links (design 5.2), re-checked by its rule. */
function linkAsk(f: PrFacts, rule: LinkRule, text: string, recommendation: Command[], detail: string): Ask {
  return { kind: "decision", text, recommendation, cause: { kind: "decision", head: f.github.head, taskId: null, rule, detail } };
}

/**
 * The recommendation on a PR nobody started that PRs on their way to a merge wait on (LinkFacts.neededBy): review and merge
 * it. It goes to the inbox of the dependants' starters and approvers, since the PR itself has none.
 */
function neededByAsk(f: PrFacts, needed: readonly ItemKey[]): Ask {
  const names = [...new Set(needed.map((k) => otherName(f, k)))];
  const list = names.join(", ");
  const text = `${list} ${needed.length === 1 ? "waits" : "wait"} on this PR, and nobody has started it. Review and merge it?`;
  const reviewMerge: Command[] = [{ word: "merge", fullReview: true }];
  return {
    kind: "recommendation", text, recommendation: reviewMerge,
    cause: { kind: "recommendation", head: f.github.head, taskId: null, neededBy: needed.map(itemId) },
    inbox: f.links?.neededByPeople ?? [],
    options: [
      { label: "Review and merge", commands: reviewMerge }, { label: "Merge", commands: [{ word: "merge", fullReview: false }] },
      { label: "Review", commands: [{ word: "review" }] }, { label: "Hold", commands: [{ word: "hold" }] },
    ],
  };
}

/** Whether what starts a task of this kind still holds: a failed-twice question is gone once it does not. */
function triggerHolds(f: Facts, kind: TaskKind): boolean {
  if (f.kind === "issue") return kind === "implement" ? f.implementationPr === null : true;
  switch (kind) {
    case "ci-fix": return f.ci.state === "red" || f.merge.failedAlone !== null;
    case "conflict":
    case "update": return f.merge.mergeable === "conflicting";
    case "fix": return f.row.parts.some((p) => p.state === "planned");
    default: return true;
  }
}

// ---- builders ------------------------------------------------------------------------------------------------------------

function recommendationCause(head: string | null, taskId: number | null, pr?: number): Cause {
  return pr === undefined ? { kind: "recommendation", head, taskId } : { kind: "recommendation", head, taskId, pr };
}

/**
 * Goal review's one recommendation. Once a fix pushed the head, the review's own text describes code that changed, so the
 * question is asked from the parts' state: the fixed parts, the listed ones, and a fix of the blocking listed parts or a merge.
 */
/**
 * A review that finds the PR incomplete or wrong, so that only its author can finish it, recommends `ask author`: AutoCraft
 * asks the author at once with the review's words, and the item waits for their push (owner, 11-28, AUTO-162), which check 8
 * reviews. A reply from the author instead sends the recommendation to the maintainers as the question. Only for a review a
 * person started: the automatic rule's reviews, and a PR whose author is a bot, come to the maintainers as the question.
 */
function authorRoute(f: PrFacts): Next | null {
  const rec = f.review.recommendation;
  const c = rec?.commands.length === 1 ? rec.commands[0]! : null;
  if (!rec || c?.word !== "ask-author" || !f.row.started || f.row.started.login === AUTO_RULE) return null;
  const author = f.github.author;
  if (!author || isBotLogin(author)) return null;
  const ref = refs.login(author);
  const at = since(f, "author", ref);
  if (f.github.authorActiveAt && f.github.authorActiveAt > at) return null;
  const words = c.words?.trim() || rec.text;
  const effect: Effect = {
    item: f.item, as: null, key: `ask-author:${itemId(f.item)}:review:${f.review.lastReviewTaskId ?? "none"}`, kind: "ask-author", author,
    body: `${words}\n\nAutoCraft reviews the pull request again after your next push.`,
  };
  return wait({ kind: "author", ref, since: at, detail: { what: "push", asked: words } }, [effect], "The review found the PR incomplete: its author was asked");
}

/**
 * Whether the PR's conflict resolution on AutoCraft's side (`Landing.resolution`) still holds for a merge batch: no batch found
 * that same resolution no longer merging with the default branch (`MergeFacts.refused.conflict`). A head that merged cleanly then
 * has no commit to tell one from the next, so a refusal after it counts.
 */
function resolutionHolds(f: PrFacts): boolean {
  const r = f.landing.resolution;
  if (!r) return false;
  const judged = f.merge.refused?.conflict;
  return !(judged && judged.commit === r.commit && (r.commit !== null || f.merge.refused!.at >= r.at));
}

/**
 * Check 13 for a branch that conflicts with the default branch and whose landing is on AutoCraft's side: a conflict task resolves it
 * there (its push target is AutoCraft's own branch), and a merge batch merges the head with the resolved tree (19), which lands the
 * PR's own commits unchanged. Two failed tries at the head ask the author (`ownSideConflictRoute`), unless both were AutoCraft's own
 * fault, which the failed-twice question names (new code tries again).
 */
function ownSideConflict(f: PrFacts): Next {
  const t = f.tries.conflict;
  if (workTries(t) >= WORK_TRIES_MAX && (t?.own ?? 0) < workTries(t)) return ownSideConflictRoute(f);
  const stale = f.landing.resolution && f.merge.refused?.conflict;
  const why = stale ? `The conflict's resolution no longer merges with the default branch at ${short(f.merge.refused!.conflict!.main)}: it is resolved again`
    : "The branch conflicts with the default branch and cannot take its merge from AutoCraft: the conflict is resolved for a merge batch";
  return start(f, "conflict", null, { batchResolve: true }, why);
}

/**
 * A branch that conflicts with the default branch and cannot take its merge from AutoCraft, whose conflict AutoCraft failed to
 * resolve twice at this head. A fork's author is asked to update the branch and AutoCraft waits for their push, at which the work
 * goes on. A bot author, an author who replied without pushing since this ask, or a branch in the repo itself (one GitHub refuses
 * AutoCraft's pushes on, such as a protected branch) makes it a question for the maintainers, who can resolve the conflict on GitHub.
 */
function ownSideConflictRoute(f: PrFacts): Next {
  const branch = f.github.defaultBranch;
  const workflows = f.landing.why === "fork-workflows";
  const why = workflows ? `, which has changed CI workflow files (.github/workflows) since. GitHub lets no app push workflow changes to a fork`
    : `. GitHub refuses AutoCraft's pushes to this branch`;
  const text = `${f.github.fork ? "This pull request comes from a fork, and its branch" : "This pull request's branch"} conflicts with ${branch}${why}, and AutoCraft could not resolve the conflict on its own side.`;
  const author = f.github.fork ? f.github.author : null;
  if (author && !isBotLogin(author)) {
    const ref = refs.login(author);
    const asked = `Please merge ${branch} into your branch (or rebase it on ${branch}), resolve the conflicts and push.`;
    // Only this ask's own wait counts: an earlier author wait (a review's ask) says nothing of whether they saw this one.
    const w = f.row.wait;
    const at = w && w.kind === "author" && w.ref === ref && w.detail.asked === asked ? w.since : f.now;
    if (!(f.github.authorActiveAt && f.github.authorActiveAt > at)) {
      const effect: Effect = {
        item: f.item, as: null, key: `ask-author:${itemId(f.item)}:fork-conflict:${f.github.head}`, kind: "ask-author", author,
        body: `${text}\n\n${asked} AutoCraft goes on after your next push.`,
      };
      return wait({ kind: "author", ref, since: at, detail: { what: "push", asked } }, [effect], "The fork's branch conflicts and cannot take the default branch's merge: its author was asked to update it");
    }
  }
  const who = f.github.fork ? "The author can update the branch, or a maintainer resolves the conflict on GitHub" : "A maintainer resolves the conflict on GitHub, or lets AutoCraft push to the branch";
  return {
    type: "ask", ask: cannotAsk(f, "cannot-push", `${text} ${who}; AutoCraft goes on at the new head.`, [], workflows ? "fork-workflows" : "push-denied"),
    why: "The branch conflicts and cannot take the default branch's merge from AutoCraft",
  };
}

function recommendationAsk(f: PrFacts): Ask {
  const cause = recommendationCause(f.github.head, f.review.lastReviewTaskId);
  const parts = f.row.parts;
  if (parts.some((p) => p.state === "fixed" && p.fixedAt === f.github.head)) {
    const nums = (state: Part["state"], blocking?: true) => parts.filter((p) => p.state === state && (!blocking || p.blocking)).map((p) => p.n);
    const fixed = nums("fixed"), listed = nums("listed"), blocking = nums("listed", true);
    const text = [
      `Fixed: part ${fixed.join(", ")}.`,
      listed.length ? `Listed and not fixed: part ${listed.join(", ")}.` : "",
      blocking.length ? `Fix the blocking part ${blocking.join(", ")}?` : "Merge?",
    ].filter(Boolean).join(" ");
    return { kind: "recommendation", text, recommendation: blocking.length ? [{ word: "fix", parts: blocking }] : [{ word: "merge", fullReview: false }], cause };
  }
  const rec = f.review.recommendation;
  return {
    kind: "recommendation",
    text: rec?.text ?? "The review is done and the planned work is made. Merge?",
    recommendation: rec?.commands ?? [{ word: "merge", fullReview: false }],
    cause,
  };
}

function issueRecommendationAsk(f: IssueFacts): Ask {
  const review = f.review;
  const implement: Command = { word: "implement", thenMerge: false };
  return {
    kind: "recommendation",
    text: review?.recommendation?.text ?? "The issue review is done. Implement it?",
    recommendation: review?.recommendation?.commands ?? [implement],
    options: [{ label: "Implement", commands: [implement] }, { label: "Ask the reporter", commands: [{ word: "ask-author" }] }, { label: "Backlog", commands: [{ word: "backlog" }] }, { label: "Close", commands: [{ word: "close" }] }],
    cause: recommendationCause(null, review?.taskId ?? null),
  };
}

/** A write-maintainer decides a rule-approved PR whose head the rule may not merge: merge it in their name, release or close it. */
function sensitiveAsk(f: PrFacts, reasons: string[]): Ask {
  const merge: Command = { word: "merge", fullReview: false };
  return {
    kind: "decision",
    text: `The automatic merge rule approved this pull request, but it does not merge its head ${short(f.github.head)}: ${reasons.join("; ")}. Merge it?`,
    recommendation: [merge],
    options: [{ label: "Merge", commands: [merge] }, { label: "Release", commands: [{ word: "release" }] }, { label: "Close", commands: [{ word: "close" }] }],
    cause: { kind: "decision", head: f.github.head, taskId: null },
  };
}

function cannotAsk(f: PrFacts, rule: CannotRule, text: string, recommendation: Command[], detail = f.merge.refused?.reason): Ask {
  return { kind: "cannot", text, recommendation, cause: { kind: "cannot", head: f.github.head, rule, detail } };
}

function humanRuleText(rule: CannotRule, reason: string | undefined): string {
  // `human-review` is any refusal only a person can clear; the review wording only where the reason is a required review.
  if (rule === "human-review" && (!reason || /\breview/i.test(reason))) return "The repo requires a review by a person. Review it on GitHub; AutoCraft merges when it is approved.";
  return `GitHub refuses the merge for a rule only a person can satisfy${reason ? `: ${reason}` : ""}.`;
}

/** Work tries at one head: failed runs, and a nothing-to-do whose trigger held, which counts as a failed try (design 3.4). */
function workTries(t: Tries | undefined): number {
  return t ? Math.max(t.work, t.nothingToDo ? 1 : 0) : 0;
}

/**
 * Starts a task next() decided. Two failed work tries of the kind at this head ask failed-twice instead: next() never
 * starts a third try (design 3.5).
 */
function start(f: Facts, kind: TaskKind, scope: TaskScope | null, trigger: TaskTrigger, why: string): Next {
  const head = headOf(f);
  const key = triesKey({ kind });
  const t = key ? f.tries[key] : undefined;
  if (t && workTries(t) >= WORK_TRIES_MAX) {
    const own = (t.own ?? 0) >= workTries(t);
    return { type: "ask", ask: failedTwiceAsk({ kind, scope, instruction: null, trigger, headAtStart: head }, t.lastTaskId ?? 0, undefined, own), why: `${why}; two tries failed at this head` };
  }
  return startSpec(f, { item: f.item, kind, scope, pushes: pushesOf(kind, scope), instruction: null, trigger, requestedBy: null, headAtStart: head }, why);
}

/** A task kind in words, for history lines and questions. */
export const KIND_WORDS: Record<TaskKind, string> = {
  review: "Review", fix: "Fix", "ci-fix": "CI fix", conflict: "Conflict fix", update: "Update from the default branch", implement: "Implementation", do: "The requested change",
};

/**
 * The failed-twice question (design 3.5), asked by next() before a third try and by the reducer when a task's second try
 * fails: a yes tries once more (an answer resets the counts); a do task's yes sends its instruction again. `own`: every try
 * failed for AutoCraft's own fault, so the question also ends when new code is deployed (Tries.own).
 */
export function failedTwiceAsk(task: Pick<Task, "kind" | "scope" | "instruction" | "trigger" | "headAtStart">, taskId: number, why?: string, own = false): Ask {
  const again: Command[] = task.kind === "do" && task.instruction ? [{ word: "do", instructions: task.instruction, form: task.scope === "push" ? "push" : "read-only" }] : [];
  const what = `${KIND_WORDS[task.kind]}${task.kind === "review" && task.scope ? ` (${task.scope})` : ""}`;
  const checks = task.trigger.failingChecks;
  // A ci-fix for a batch the PR failed alone in: a yes sets that batch aside and the queue tests the PR again (reduce.ts).
  const batch = task.kind === "ci-fix" ? task.trigger.failedBatch : undefined;
  const at = task.headAtStart ? short(task.headAtStart) : "the head";
  const fromDefault = task.kind === "ci-fix" ? task.trigger.fromDefault : undefined;
  const whose = (fromDefault ? ` The failures are the default branch's: they also failed there at ${short(fromDefault)}.` : "")
    + (own ? " Both failures were AutoCraft's own, not the work's: a new AutoCraft version tries again by itself." : "");
  return {
    kind: "failed-twice",
    text: batch
      ? `${what} failed twice at ${at}${why ? `: ${why}` : ""}.${whose} The PR failed alone in merge batch ${batch.id}. Batch it again, or answer with instructions?`
      : `${what} failed twice at ${at}${why ? `: ${why}` : ""}.${whose} Try again, or answer with instructions?`,
    recommendation: again,
    options: [{ label: batch ? "Batch again" : "Try again", commands: again }, { label: "Hold", commands: [{ word: "hold" }] }],
    cause: { kind: "failed-twice", head: task.headAtStart, task: task.kind, taskId, ...(checks?.length ? { trigger: checks.join(", ") } : {}) },
  };
}

function headOf(f: Facts): string | null {
  return f.kind === "pr" ? f.github.head : f.github.defaultHead;
}

function startSpec(f: Facts, spec: TaskSpec, why: string): Next {
  return { type: "start-task", task: spec, hold: queuedHold(spec, f), why };
}

function specOf(task: Task): TaskSpec {
  return { item: task.item, kind: task.kind, scope: task.scope, pushes: task.pushes, instruction: task.instruction, trigger: task.trigger, requestedBy: task.requestedBy, headAtStart: task.headAtStart, taskId: task.id };
}

function wait(w: Wait, effects: Effect[], why: string): Next {
  return { type: "wait", wait: w, effects, why };
}

function githubHold(f: Facts, detail: Extract<Wait, { kind: "github" }>["detail"]): Wait {
  const ref = refs.item(f.item);
  return { kind: "github", ref, since: since(f, "github", ref), detail };
}

function githubWait(f: Facts, detail: Extract<Wait, { kind: "github" }>["detail"], why: string): Next {
  return wait(githubHold(f, detail), [], why);
}

function ciWait(f: PrFacts, reruns?: number, extra: Pick<CiWait["detail"], "reportBy" | "restart" | "build"> = {}): Wait {
  const ref = refs.head(f.github.head);
  return { kind: "ci", ref, since: since(f, "ci", ref), detail: { head: f.github.head, running: f.ci.running, total: f.ci.total, reruns, ...(f.ci.build ? { build: true as const } : {}), ...extra } };
}

/** The wait for the default branch whose red head `sha` fails the head's `checks` too (CiFacts.onDefault); its `main-ci` event re-checks it. */
function mainWait(f: PrFacts, on: { sha: string; checks: string[] }): Wait {
  const ref = refs.main(f.item.repo);
  return { kind: "ci", ref, since: since(f, "ci", ref), detail: { head: f.github.head, running: f.ci.running, total: f.ci.total, main: on } };
}

/** A workspace of the repo got ready this long after a workspace or pod failure before it ends that failure's infra wait. */
export const INFRA_READY_MIN_MS = 5 * 60_000;

/**
 * Whether a workspace of the item's repo got ready at least INFRA_READY_MIN_MS after a failure on `layer` at `failedAt`: the
 * workspaces work there again, so a failure of the workspace or pod layer is tried again at once (design 3.5). The launcher
 * sends the re-check when a workspace gets ready (src/build/core-events.ts workspaceReady).
 */
function readySince(f: Facts, layer: InfraLayer, failedAt: string): boolean {
  if (layer !== "workspace" && layer !== "pod") return false;
  const at = f.pods.readyAt;
  return at !== undefined && Date.parse(at) - Date.parse(failedAt) >= INFRA_READY_MIN_MS;
}

/**
 * Check 15 while no check reported at the head (design 5.1). The item waits `ci` until the report bound (twice the repo's median
 * CI time, at least 30 minutes) counted from when the head was seen; at the bound AutoCraft cancels and reruns the head's
 * workflow runs once (`restart-ci`). With no run to restart, a restart that failed, or still no check by the next bound after
 * it, only a person can start CI (a disabled or broken workflow, path filters the head does not match): the approver is asked
 * `cannot`. A restart sent before a person's answer or command no longer counts (`triesSince`), so a yes restarts the runs once
 * more. A check that reports, or a new head, ends each of these.
 */
function unreported(f: PrFacts): Next {
  const ci = f.ci, head = f.github.head;
  const bound = ciReportBoundMs(ci.medianMs);
  const minutes = Math.round(bound / 60_000);
  const answered = f.row.triesSince;
  const last = ci.restart?.last ?? null;
  const sent = last && !(last.state !== "pending" && answered !== null && Date.parse(last.at) < Date.parse(answered)) ? last : null;
  // Sent and not settled: the next bound counts from when it settles, so the timer comes back once more after that.
  if (sent?.state === "pending") return wait(ciWait(f, undefined, { restart: true, reportBy: iso(Date.parse(sent.at) + bound) }), [], `Restarting the workflow runs at ${short(head)}, where no check reported`);
  if (sent?.state === "failed") return silent(f, `the restart of its workflow runs failed: ${sent.error ?? "no reason given"}`);
  if (sent?.state === "done" && sent.runs === 0) return silent(f, "the head has no workflow run");
  if (sent?.state === "done" && sent.rerun === 0) return silent(f, "its workflow runs ended without reporting a check");
  const from = sent ? sent.at : ci.seenAt;
  if (!from) return wait(ciWait(f), [], `No check reported at ${short(head)} yet`);
  const due = Date.parse(from) + bound;
  if (Date.parse(f.now) < due) {
    return wait(ciWait(f, undefined, { reportBy: iso(due), ...(sent ? { restart: true as const } : {}) }), [], `No check reported at ${short(head)} yet; the ${minutes}-minute bound ends at ${iso(due).slice(11, 16)}`);
  }
  if (sent) return silent(f, `no check reported within ${minutes} minutes after its workflow runs were restarted`);
  const restart: Effect = { item: f.item, as: null, key: `restart-ci:${itemId(f.item)}:${head}:${(ci.restart?.sent ?? 0) + 1}`, kind: "restart-ci", head };
  return wait(ciWait(f, undefined, { restart: true, reportBy: iso(Date.parse(f.now) + bound) }), [restart], `No check reported at ${short(head)} within ${minutes} minutes: cancel and rerun its workflow runs once`);
}

function silent(f: PrFacts, reason: string): Next {
  const at = short(f.github.head);
  const text = `CI never started at ${at}: ${reason}. Start it on GitHub (enable or fix the workflow, or push a commit its filters run on), then reply yes to restart its workflow runs once more; a check that reports or a new head ends this.`;
  return { type: "ask", ask: cannotAsk(f, "ci-silent", text, [], reason), why: `CI never started at ${at}: ${reason}` };
}

/**
 * Check 15 in a repo with no CI when nothing builds the head: a request for AutoCraft's build and test of it (design Q5). Past
 * BUILD_CHECK_LOSSES tasks that could not run, the item waits `infra` on the pod layer, and asks again an hour after the last loss.
 */
function requestBuild(f: PrFacts, b: BuildCheck): Next {
  const head = f.github.head;
  if (b.lost >= BUILD_CHECK_LOSSES && b.lostAt !== null && Date.parse(f.now) - Date.parse(b.lostAt) < INFRA_RECHECK_MS) {
    const error = `AutoCraft's build and test of ${short(head)} could not run ${b.lost} times${b.error ? `: ${b.error}` : ""}`;
    return wait(infraWait(f, "pod", undefined, error), [], error);
  }
  const request: Effect = { item: f.item, as: null, key: `build-check:${itemId(f.item)}:${head}:${b.tries + 1}`, kind: "build-check", head };
  return wait(ciWait(f, undefined, { build: true }), [request], `The repo has no CI: AutoCraft builds and tests ${short(head)}`);
}

const iso = (ms: number): string => new Date(ms).toISOString();

function infraWait(f: Facts, layer: HealthLayer, taskId: number | undefined, error: string): Wait {
  return { kind: "infra", ref: layer, since: f.infra[layer] ?? since(f, "infra", layer), detail: { layer, taskId, error } };
}

function pausedWait(f: Facts, p: Pause): PausedWait {
  const at = since(f, "paused", p.ref);
  if (p.by === "limit") return { kind: "paused", ref: p.ref, since: at, until: p.until, detail: { by: "limit", step: p.step } };
  return { kind: "paused", ref: p.ref, since: at, detail: { by: p.by, step: p.step } };
}

/** A wait keeps its start while the row already waits on the same kind and ref, so re-running next() changes nothing. */
function since(f: Facts, kind: WaitKind, ref: string): string {
  const w = f.row.wait;
  return w && w.kind === kind && w.ref === ref ? w.since : f.now;
}

function isTarget(t: FailingTest, targets: FailingTest[]): boolean {
  return targets.some((x) => x.id === t.id || (x.location !== undefined && x.location === t.location));
}

function short(sha: string | null): string {
  return sha ? sha.slice(0, 7) : "none";
}
