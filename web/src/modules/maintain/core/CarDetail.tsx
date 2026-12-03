// What one merge car shows when opened: the line saying what it waits on, its times, its checks (required first) and its timeline.
// The data is the queue endpoint's (src/dash/api/v2/queue.ts); nothing here is a stored note, so it cannot show an old wait.
import { useId, useState } from "react";
import { CheckCircleIcon, CircleDashedIcon, CircleNotchIcon, MinusCircleIcon, XCircleIcon } from "@phosphor-icons/react";
import { t } from "../../../../../src/i18n/index.ts";
import type { CarFeedEntry, CarWait, QueueCarShape, QueueCheckShape } from "../../../api/v2";
import { clock, span } from "../../../lib/format";
import { TextLink } from "../../../ui/atoms/TextLink";
import { cn } from "../../../ui/cn";
import { DisclosureButton } from "../../../ui/molecules/DisclosureButton";

/** The one line of what the car waits on now. */
export function waitLine(w: CarWait): string {
  switch (w.kind) {
    case "building": return w.note ?? t("Building the car");
    case "no-report": return w.until ? t("No check has reported yet; the report bound ends at {time}", { time: clock(w.until) }) : t("No check has reported yet");
    case "checks": {
      const names = w.pending.slice(0, 2).join(", ");
      return w.pending.length > 2 ? t("Waiting for {names} and {n} more", { names, n: w.pending.length - 2 }) : t("Waiting for {names}", { names });
    }
    case "unreported": return t("A required check never reports on cars: {names}", { names: w.names.join(", ") });
    case "landing": return t("Every check ended; the next pass lands it");
    case "culprit": return w.job ? t("{job} failed; finding which PR caused it", { job: w.job }) : t("A job failed; finding which PR caused it");
    case "fixing": {
      const job = w.job ?? t("A job");
      return w.task !== null ? t("{job} failed with no pull request named in the log; a model triages it in task #{task}", { job, task: w.task }) : t("{job} failed with no pull request named in the log; a model triage is asked", { job });
    }
    case "failed": return w.job ? t("{job} failed", { job: w.job }) : t("A job failed");
    case "green": return t("Green; it lands next");
  }
}

const STATE: Record<QueueCheckShape["state"], { Icon: typeof CheckCircleIcon; cls: string; text: () => string }> = {
  pending: { Icon: CircleDashedIcon, cls: "text-ink/60", text: () => t("Pending") },
  running: { Icon: CircleNotchIcon, cls: "text-accent-ink", text: () => t("Running") },
  passed: { Icon: CheckCircleIcon, cls: "text-ok", text: () => t("Passed") },
  failed: { Icon: XCircleIcon, cls: "text-bad", text: () => t("Failed") },
  skipped: { Icon: MinusCircleIcon, cls: "text-ink/60", text: () => t("Skipped") },
};

/** How long a check took, or has run so far. */
const took = (c: QueueCheckShape, now: number): string | null =>
  c.startedAt ? span(Math.max(0, (c.completedAt ? Date.parse(c.completedAt) : now) - Date.parse(c.startedAt))) : null;

function Checks({ checks, now }: { checks: QueueCheckShape[]; now: number }) {
  if (!checks.length) return <p className="text-sm text-ink/60">{t("No check has reported yet.")}</p>;
  return (
    <ul aria-label={t("Checks")} className="divide-y divide-line">
      {checks.map((c) => {
        const { Icon, cls, text } = STATE[c.state];
        const d = took(c, now);
        return (
          <li key={c.name} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 py-1.5 text-sm">
            <span className={cn("inline-flex items-center gap-1 text-xs font-medium", cls)}><Icon aria-hidden weight="bold" />{text()}</span>
            <span className="min-w-0 break-words">{c.name}</span>
            <span className="text-xs text-ink/60">{c.role === "required" ? t("required") : c.role === "optional" ? t("optional") : ""}</span>
            {d && <span className="num text-xs text-ink/60">{d}</span>}
            {c.url && <TextLink href={c.url} className="ml-auto text-xs" aria-label={t("Log of {name}", { name: c.name })}>{t("Log")}</TextLink>}
          </li>
        );
      })}
    </ul>
  );
}

function feedText(e: CarFeedEntry): string {
  const pr = e.number === null ? "" : `#${e.number}`;
  const why = e.text ?? "";
  switch (e.kind) {
    case "opened": return t("Car opened");
    case "rebuilt": return t("Rebuilt from an earlier car");
    case "split": return t("Split from a car that failed");
    case "ci-started": return t("CI started");
    case "rerun": return t("Failed jobs rerun");
    case "failed": return why ? t("{job} failed", { job: why }) : t("A job failed");
    case "left": return why ? t("{pr} left the car: {reason}", { pr, reason: why }) : t("{pr} left the car", { pr });
    case "ejected": return why ? t("{pr} ejected as the culprit: {reason}", { pr, reason: why }) : t("{pr} ejected as the culprit", { pr });
    case "landed": return t("Landed");
    case "superseded": return why ? t("Replaced by a newer car: {reason}", { reason: why }) : t("Replaced by a newer car");
    case "ended": return why ? t("Ended: {reason}", { reason: why }) : t("Ended");
  }
}

/** A car's timeline, oldest first, with the clock time of each line. */
export function Feed({ feed, label }: { feed: CarFeedEntry[]; label: string }) {
  if (!feed.length) return null;
  return (
    <ol aria-label={label} className="flex flex-col gap-1">
      {feed.map((e, i) => (
        <li key={`${e.at}-${e.kind}-${e.number ?? ""}-${i}`} className="flex gap-2 text-sm">
          <span className="num w-11 shrink-0 text-xs leading-5 text-ink/60">{clock(e.at)}</span>
          <span className="min-w-0 break-words">{feedText(e)}</span>
        </li>
      ))}
    </ol>
  );
}

const isDesktop = (): boolean => typeof window !== "undefined" && !!window.matchMedia?.("(min-width: 768px)").matches;

/** The "waits on" line, then a fold with the car's times, checks and timeline. Closed on a phone, open on a desktop. */
export function CarDetail({ c, now }: { c: QueueCarShape; now: number }) {
  const id = useId();
  const [open, setOpen] = useState(isDesktop);
  const started = c.ciStartedAt ? Date.parse(c.ciStartedAt) : null;
  const facts: [string, string][] = [
    [t("Opened"), clock(c.openedAt)],
    ...(started !== null ? [[t("CI started"), clock(started)] as [string, string]] : []),
    ...(started !== null && c.phase === "running" ? [[t("Elapsed"), span(Math.max(0, now - started))] as [string, string]] : []),
    ...(c.ciEndsAt && c.phase === "running" ? [[t("Expected end"), clock(c.ciEndsAt)] as [string, string]] : []),
  ];
  return (
    <div className="mt-1">
      <p className="text-sm text-ink/80">{waitLine(c.wait)}</p>
      <div className="-ml-4 mt-0.5 max-w-xs">
        <DisclosureButton open={open} onToggle={setOpen} controls={id} className="min-h-9 px-4 py-1 text-xs">{t("Checks and timeline")}</DisclosureButton>
      </div>
      {open && (
        <div id={id} className="mt-1 flex flex-col gap-3 rounded-md border border-line bg-raised px-3 py-2">
          <dl className="flex flex-wrap gap-x-5 gap-y-1 text-sm">
            {facts.map(([k, v]) => <div key={k} className="flex gap-1.5"><dt className="text-ink/60">{k}</dt><dd className="num">{v}</dd></div>)}
          </dl>
          <Checks checks={c.checks} now={now} />
          <Feed feed={c.feed} label={t("Timeline of car {n}", { n: c.index })} />
        </div>
      )}
    </div>
  );
}
