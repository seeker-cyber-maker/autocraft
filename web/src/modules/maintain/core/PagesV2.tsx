// Home, the merge queue and the Work queue on the new core: each renders the one response of its /api/v2 read (design 8.3), with the same state line as every page.
import { Link } from "react-router-dom";
import { t } from "../../../../../src/i18n/index.ts";
import { useQuery } from "../../../api/client";
import type { AgentTask, ItemKey } from "../../../api/v2";
import type { ViewProps } from "../../../registry/types";
import { EmptyState } from "../../../ui/atoms/EmptyState";
import { Pending } from "../../../ui/atoms/Pending";
import { TimeAgo } from "../../../ui/atoms/TimeAgo";
import { cn } from "../../../ui/cn";
import { costText } from "../../../lib/format";
import { ItemRef } from "../../../ui/molecules/ItemRef";
import { RowList } from "../../../ui/molecules/RowList";
import { Section } from "../../../ui/molecules/Section";
import { Page } from "../../../ui/organisms/Page";
import { labelText, StateLine } from "./StateLine";

const ref = (k: ItemKey) => `${k.repo}#${k.number}`;
const ItemLink = ({ k, title }: { k: ItemKey; title?: string }) => <ItemRef repo={k.repo} number={k.number} title={title} github={false} className="w-auto flex-none" />;
const Rows = RowList;
const Empty = ({ text }: { text: string }) => <EmptyState className="px-0 py-0 text-ink/60">{text}</EmptyState>;

export function HomeV2View(_: ViewProps) {
  const { data: d, error } = useQuery("v2:home", (a) => a.v2.home());
  if (!d) return <Pending error={error} />;
  const calls = d.runners.reduce((n, r) => n + r.runs, 0);
  const runnerLine = d.runners.length === 0
    ? t("0 Task Runners connected")
    : d.runners.length === 1 ? t("1 Task Runner running {n} calls", { n: calls }) : t("{count} Task Runners running {n} calls", { count: d.runners.length, n: calls });
  return (
    <Page narrow title={t("Home")}>
      <Link to="/runner" className="flex min-h-11 items-center gap-2.5 rounded-xl border border-line bg-raised px-3.5 py-2.5 text-sm hover:bg-ink/[0.04]">
        <span aria-hidden className={cn("size-2.5 shrink-0 rounded-full", d.runners.length ? "bg-ok" : "bg-bad")} />
        <span className="min-w-0 flex-1">{runnerLine}{d.runners.length === 0 && <span className="font-semibold text-accent-ink"> · {t("Set up a Task Runner")}</span>}</span>
      </Link>
      <Section title={t("Needs your answer")}>
        {d.inbox.length === 0 ? <Empty text={t("Nothing waits for you.")} /> : (
          <Rows>{d.inbox.map((r) => (
            <li key={ref(r.item)} className="flex flex-col gap-1 px-3 py-2.5">
              <ItemLink k={r.item} title={r.title} />
              <StateLine s={r} />
            </li>
          ))}</Rows>
        )}
      </Section>
      {d.notes.length > 0 && (
        <Section title={t("Notes to you")} count={d.notes.length}>
          <Rows>{d.notes.map((r) => (
            <li key={ref(r.item)} className="flex flex-col gap-1 px-3 py-2.5">
              <ItemLink k={r.item} title={r.title} />
              <p className="min-w-0 break-words text-sm text-ink/80"><span className="font-medium">@{r.note.from}</span>: {r.note.text} <TimeAgo iso={r.note.at} className="text-ink/50" /></p>
            </li>
          ))}</Rows>
        </Section>
      )}
      {d.delayed.length > 0 && (
        <Section title={t("Waiting longer than expected")}>
          <Rows>{d.delayed.map((r) => <li key={ref(r.item)} className="flex flex-col gap-1 px-3 py-2.5"><ItemLink k={r.item} title={r.title} /><StateLine s={r} /></li>)}</Rows>
        </Section>
      )}
      <Section title={t("Repositories")}>
        {d.repos.length === 0 ? <Empty text={t("No tracked repositories.")} /> : (
          <Rows>{d.repos.map((r) => (
            <li key={r.repo} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-2.5 text-sm">
              <Link className="font-medium underline" to={`/items?q=${encodeURIComponent(r.repo)}`}>{r.repo}</Link>
              <span className="text-ink/70">{t("{n} queued", { n: r.queued })} · {t("{n} working", { n: r.working })} · {t("{n} asking", { n: r.asking })} · {t("{n} waiting", { n: r.waiting })}</span>
            </li>
          ))}</Rows>
        )}
      </Section>
      <Section title={t("Running now")}>
        {d.running.length === 0 ? <Empty text={t("Nothing is running.")} /> : (
          <Rows>{d.running.map((r) => (
            <li key={r.taskId} className="flex flex-wrap items-center gap-x-3 px-3 py-2 text-sm">
              <ItemLink k={r.item} /><span>{r.kind}</span><span className="text-ink/60">{r.runner ?? ""}</span><TimeAgo iso={r.since} className="text-ink/50" />
            </li>
          ))}</Rows>
        )}
      </Section>
      <p className="text-xs text-ink/50">{Object.entries(d.counts).filter(([, n]) => n > 0).map(([l, n]) => `${labelText(l as never)} ${n}`).join(" · ")}</p>
    </Page>
  );
}

export function QueueV2View(_: ViewProps) {
  const { data: d, error } = useQuery("v2:queue", (a) => a.v2.queue());
  const agents = useQuery("v2:agents", (a) => a.v2.agents()).data;
  if (!d) return <Pending error={error} />;
  const live = [...(agents?.running ?? []), ...(agents?.queued ?? [])];
  return (
    <Page narrow title={t("Work queue")}>
      {live.length > 0 && <Section title={t("Tasks")}><TaskRows tasks={live} /></Section>}
      {d.repos.map((r) => (
        <Section key={r.repo} title={`${t("Merge queue")}: ${r.repo}`}>
          {r.entries.length === 0 ? <Empty text={t("Nothing is queued to merge.")} /> : (
            <Rows>{r.entries.map((e) => (
              <li key={ref(e.item)} className="flex flex-col gap-1 px-3 py-2.5">
                <div className="flex flex-wrap items-baseline gap-x-3 text-sm">
                  <span className="num text-ink/60">#{e.place}</span><ItemLink k={e.item} title={e.title} />
                  <span className="text-ink/60">{e.mode === "batch" ? t("batch {n}", { n: e.batch ?? 0 }) : e.mode === "direct" ? t("direct") : ""}{e.fresh ? ` · ${t("CI fresh")}` : ""}{e.redMain ? ` · ${t("red main")}` : ""}</span>
                </div>
                <StateLine s={e} />
                {e.refused && <p className="text-sm text-warn">{e.refused}</p>}
              </li>
            ))}</Rows>
          )}
        </Section>
      ))}
    </Page>
  );
}

function TaskRows({ tasks }: { tasks: AgentTask[] }) {
  return (
    <Rows>{tasks.map((k) => (
      <li key={k.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
        <ItemLink k={k.item} /><span>{k.kind}{k.scope ? ` (${k.scope})` : ""}</span><span className="text-ink/70">{k.state}{k.outcome ? `, ${k.outcome}` : ""}</span>
        {k.runner && <span className="text-ink/60">{k.runner}</span>}
        {k.requestedBy && <span className="text-ink/60">{t("by {who}", { who: k.requestedBy })}</span>}
      </li>
    ))}</Rows>
  );
}

export function AgentsV2View(_: ViewProps) {
  const { data: d, error } = useQuery("v2:agents", (a) => a.v2.agents());
  if (!d) return <Pending error={error} />;
  return (
    <Page narrow title={t("Agents")}>
      <Section title={t("Running")}>{d.running.length ? <TaskRows tasks={d.running} /> : <Empty text={t("Nothing is running.")} />}</Section>
      <Section title={t("Waiting")}>{d.queued.length ? <TaskRows tasks={d.queued} /> : <Empty text={t("Nothing is waiting.")} />}</Section>
      <Section title={t("Recently finished")}>{d.recent.length ? <TaskRows tasks={d.recent} /> : <Empty text={t("Nothing yet.")} />}</Section>
      {d.byRunner.length > 0 && (
        <Section title={t("Task Runners")}>
          <Rows>{d.byRunner.map((r) => <li key={r.login} className="px-3 py-2 text-sm">{r.login}: {t("{n} running", { n: r.running })} · {costText(r.cost24h, r.costUnreported24h)} / 24h</li>)}</Rows>
        </Section>
      )}
    </Page>
  );
}
