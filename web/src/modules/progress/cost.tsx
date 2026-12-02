// The Stats page's spend of model calls (operators and maintainers) and, folded under Details, the model calls per step.
import { useState } from "react";
import { t } from "../../../../src/i18n/index.ts";
import { useQuery } from "../../api/client";
import type { CostResponse, RatesResponse, SpendTotals } from "../../api/v2";
import { num } from "../../lib/format";
import { ErrorLine } from "../../ui/atoms/ErrorLine";
import { Pending } from "../../ui/atoms/Pending";
import { Th } from "../../ui/atoms/Th";
import { Block } from "../../ui/molecules/Block";
import { compact } from "../../ui/molecules/BarList";
import { DisclosurePanel } from "../../ui/molecules/DisclosurePanel";
import { Segmented } from "../../ui/molecules/Segmented";
import { Stat } from "../../ui/molecules/Stat";
import { Tabs } from "../../ui/molecules/Tabs";
import { cn } from "../../ui/cn";
import { Columns, Legend, type Column } from "./charts";

const usd = (v: number) => (v > 0 && v < 0.01 ? "<$0.01" : `$${v.toLocaleString("en", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const axisUsd = (v: number) => (v >= 1000 ? `$${compact(v)}` : v >= 10 || v === 0 ? `$${Math.round(v)}` : `$${v.toFixed(v < 1 ? 2 : 1)}`);
const tokens = (s: SpendTotals) => s.input + s.output + s.cacheRead + s.cacheWrite;
const calls = (n: number) => (n === 1 ? t("1 call") : t("{n} calls", { n: num(n) }));
const items = (n: number) => (n === 1 ? t("1 item") : t("{n} items", { n: num(n) }));
/** A spend cell: never $0.00 for calls that reported no cost. */
const spendText = (s: SpendTotals) => (s.usd === 0 && s.unpriced > 0 ? t("not reported") : usd(s.usd));

/** Series colours for the four models with the most spend; the rest share one neutral. */
const SERIES = [
  { fill: "var(--st-c1)", cls: "bg-c1" },
  { fill: "var(--st-c2)", cls: "bg-c2" },
  { fill: "var(--st-c3)", cls: "bg-c3" },
  { fill: "var(--st-c4)", cls: "bg-c4" },
];
const OTHER = { fill: "rgb(var(--st-fg-rgb) / 0.35)", cls: "bg-ink/35" };

const PERIODS = [7, 30, 90] as const;
type Period = `${(typeof PERIODS)[number]}`;

export function CostBlock() {
  const [period, setPeriod] = useState<Period>("7");
  const { data: c, error, loading } = useQuery(`v2:stats-cost:${period}`, (a) => a.v2.statsCost(Number(period)));
  return (
    <Block title={t("Inference cost")} className="mt-4">
      <Segmented<Period> label={t("Period")} value={period} onChange={setPeriod} options={PERIODS.map((d) => ({ value: `${d}` as Period, label: t("{n} days", { n: d }) }))} />
      {!c ? <Pending error={error} /> : (
        <div className={cn("mt-4 space-y-4", loading && "opacity-70")}>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
            <Stat label={t("Spend")} value={usd(c.total.usd)} sub={c.total.unpriced > 0 ? t("{n} without cost", { n: num(c.total.unpriced) }) : undefined} />
            <Stat label={t("Calls")} value={num(c.total.calls)} sub={c.total.calls ? t("{usd} per call", { usd: usd(c.total.usd / c.total.calls) }) : undefined} />
            <Stat label={t("Tokens")} value={compact(tokens(c.total))} sub={t("{i} in · {o} out", { i: compact(c.total.input), o: compact(c.total.output) })} />
          </div>
          <SpendPerDay c={c} />
        </div>
      )}
      {c && <SpendBy c={c} />}
    </Block>
  );
}

function SpendPerDay({ c }: { c: CostResponse }) {
  const top = c.models.filter((m) => m.usd > 0).slice(0, SERIES.length).map((m) => m.model);
  const seriesOf = (model: string) => SERIES[top.indexOf(model)] ?? OTHER;
  const otherUsd = c.models.filter((m) => !top.includes(m.model)).reduce((a, m) => a + m.usd, 0);
  const cols: Column[] = c.perDay.map((d) => {
    const parts = top.map((m) => ({ key: m, value: d.models.find((x) => x.model === m)?.usd ?? 0, fill: seriesOf(m).fill }));
    const rest = d.models.filter((x) => !top.includes(x.model)).reduce((a, x) => a + x.usd, 0);
    return {
      key: d.day, tick: d.day.slice(5), parts: [...parts, { key: "other", value: rest, fill: OTHER.fill }],
      readout: `${d.day} · ${usd(d.usd)} · ${calls(d.calls)}`,
    };
  });
  const legend = [...top.map((m) => ({ label: `${m} ${usd(c.models.find((x) => x.model === m)!.usd)}`, cls: seriesOf(m).cls })), ...(otherUsd > 0 ? [{ label: `${t("Other models")} ${usd(otherUsd)}`, cls: OTHER.cls }] : [])];
  return (
    <section aria-labelledby="spend-day-h">
      <h3 id="spend-day-h" className="mb-2 text-sm font-semibold">{t("Spend per day, by model")}</h3>
      <Columns cols={cols} ariaLabel={t("Spend per UTC day over the last {n} days, total {usd}", { n: c.days, usd: usd(c.total.usd) })} axis={axisUsd} />
      {legend.length > 0 && <div className="mt-3"><Legend items={legend} /></div>}
      <table className="sr-only">
        <caption>{t("Spend per day")}</caption>
        <tbody>{c.perDay.map((d) => <tr key={d.day}><th scope="row">{d.day}</th><td>{usd(d.usd)}</td><td>{calls(d.calls)}</td></tr>)}</tbody>
      </table>
    </section>
  );
}

type Group = "model" | "step" | "repo";

function SpendBy({ c }: { c: CostResponse }) {
  const [group, setGroup] = useState<Group>("model");
  const rows = group === "model" ? c.models.map((m) => ({ key: m.model, name: m.model, s: m }))
    : group === "step" ? c.steps.map((s) => ({ key: s.step, name: s.title, s }))
    : c.repos.map((r) => ({ key: r.repo ?? "", name: r.repo ?? t("No repo"), s: r }));
  const head = { model: t("Model"), step: t("Step"), repo: t("Repo") }[group];
  return (
    <section className="mt-4">
      <Tabs<Group> idBase="spend" label={t("Spend by")} value={group} onChange={setGroup} options={[{ value: "model", label: t("By model") }, { value: "step", label: t("By step") }, { value: "repo", label: t("By repo") }]} />
      <div role="tabpanel" id={`spend-panel-${group}`} aria-labelledby={`spend-tab-${group}`} className="overflow-x-auto">
        {rows.length === 0 ? <p className="py-4 text-sm text-ink/60">{t("No model calls in this period.")}</p> : (
          <table className="num w-full border-collapse text-sm">
            <thead className="text-xs">
              <tr className="border-b border-line">
                <Th>{head}</Th>
                <Th right>{t("Calls")}</Th>
                <Th right className="max-md:hidden">{t("Input")}</Th>
                <Th right className="max-md:hidden">{t("Output")}</Th>
                <Th right className="max-md:hidden">{t("Cache read")}</Th>
                <Th right className="max-md:hidden">{t("Cache write")}</Th>
                <Th right>{t("Spend")}</Th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ key, name, s }) => (
                <tr key={key} className="border-b border-line last:border-0">
                  <th scope="row" className="px-3 py-1.5 text-left font-medium [overflow-wrap:anywhere]" title={name}>{name}</th>
                  <td className="px-3 py-1.5 text-right">{num(s.calls)}</td>
                  <td className="px-3 py-1.5 text-right max-md:hidden">{num(s.input)}</td>
                  <td className="px-3 py-1.5 text-right max-md:hidden">{num(s.output)}</td>
                  <td className="px-3 py-1.5 text-right max-md:hidden">{num(s.cacheRead)}</td>
                  <td className="px-3 py-1.5 text-right max-md:hidden">{num(s.cacheWrite)}</td>
                  <td className={cn("whitespace-nowrap px-3 py-1.5 text-right", s.usd === 0 && s.unpriced > 0 && "text-xs text-ink/55")}>{spendText(s)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}

/** Stats details, folded: the model calls per step. Read only while open. */
export function StatsDetails() {
  const [open, setOpen] = useState(false);
  return (
    <DisclosurePanel title={t("Details")} className="mt-4" open={open} onOpenChange={setOpen}>
      {open && <CallRates />}
    </DisclosurePanel>
  );
}

type Win = "24h" | "7d";

function CallRates() {
  const [win, setWin] = useState<Win>("24h");
  const { data: r, error, loading } = useQuery(`v2:stats-rates:${win}`, (a) => a.v2.statsRates(win));
  const hourly = win === "24h";
  return (
    <section aria-labelledby="calls-h" className="p-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h3 id="calls-h" className="text-sm font-semibold">{hourly ? t("Model calls per hour") : t("Model calls per day")}</h3>
        <Segmented<Win> label={t("Window")} value={win} onChange={setWin} className="ml-auto" options={[{ value: "24h", label: t("Last 24 hours") }, { value: "7d", label: t("Last 7 days") }]} />
      </div>
      <ErrorLine error={r ? error?.message : undefined} className="mt-2" />
      {!r ? <Pending error={error} /> : r.stages.length === 0 ? <p className="mt-3 text-sm text-ink/60">{t("No model calls in this window.")}</p> : (
        <div className={cn("mt-3", loading && "opacity-70")}>
          <div className="grid gap-x-6 gap-y-5 md:grid-cols-2">
            {r.stages.map((s) => <StepCalls key={s.step} s={s} hourly={hourly} />)}
          </div>
          <RatesTable r={r} />
        </div>
      )}
    </section>
  );
}

const sumOf = (s: RatesResponse["stages"][number], k: "runs" | "items" | "failed") => s.buckets.reduce((a, b) => a + b[k], 0);

function StepCalls({ s, hourly }: { s: RatesResponse["stages"][number]; hourly: boolean }) {
  const tick = (iso: string) => (hourly ? `${new Date(iso).getHours().toString().padStart(2, "0")}:00` : new Date(iso).toLocaleDateString("en", { weekday: "short" }));
  const cols: Column[] = s.buckets.map((b) => ({
    key: b.t, tick: tick(b.t), mark: b.failed > 0, parts: [{ key: "calls", value: b.runs, fill: "var(--st-c1)" }],
    readout: `${tick(b.t)} · ${calls(b.runs)} · ${items(b.items)}${b.failed ? ` · ${t("{n} failed", { n: b.failed })}` : ""}`,
  }));
  const failed = sumOf(s, "failed");
  return (
    <div className="min-w-0">
      <div className="mb-1 flex flex-wrap items-baseline gap-x-3">
        <h4 className="text-sm font-medium">{s.title}</h4>
        <span className="num text-xs text-ink/55">
          {calls(sumOf(s, "runs"))} · {items(sumOf(s, "items"))}
          {failed > 0 && <span className="text-bad"> · {t("{n} failed", { n: failed })}</span>}
        </span>
      </div>
      <Columns cols={cols} height={110} counts axis={(v) => compact(v)} ariaLabel={t("{step}: model calls per {unit}", { step: s.title, unit: hourly ? t("hour") : t("day") })} />
    </div>
  );
}

/** The same numbers as text. */
function RatesTable({ r }: { r: RatesResponse }) {
  return (
    <div className="mt-4 overflow-x-auto">
      <table className="num w-full text-sm">
        <thead className="text-xs">
          <tr className="border-b border-line">
            <Th>{t("Step")}</Th>
            <Th right>{t("Calls")}</Th>
            <Th right>{t("Items")}</Th>
            <Th right>{t("Failed")}</Th>
          </tr>
        </thead>
        <tbody>
          {r.stages.map((s) => (
            <tr key={s.step} className="border-b border-line last:border-0">
              <th scope="row" className="px-3 py-1.5 text-left font-medium">{s.title}</th>
              <td className="px-3 py-1.5 text-right">{num(sumOf(s, "runs"))}</td>
              <td className="px-3 py-1.5 text-right">{num(sumOf(s, "items"))}</td>
              <td className={cn("px-3 py-1.5 text-right", sumOf(s, "failed") > 0 && "text-bad")}>{num(sumOf(s, "failed"))}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
