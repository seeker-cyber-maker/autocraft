// The status comment of a started item, rendered from view() (design 7.3, 8.3): one comment per item, edited when its
// `line` changes. Pure; the write is in write.ts. A change of the place in the merge queue past QUEUE_EXACT does not change
// the line, so a merge or a new batch edits only the items near the front.
import { skillsForView } from "../skills/registry.ts";
import { t } from "../i18n/index.ts";
import { itemPath } from "../../web/src/lib/links.ts";
import type { Part, View, ViewPlan } from "../item/contract.ts";
import { planLines } from "../task/plan.ts";

export const MARKER = "<!-- autocraft:pr-status -->";
/** Places up to this one show as a number; the others show as "in the merge queue". */
export const QUEUE_EXACT = 10;

export type StatusText = { line: string; body: string };

export const partLine = (p: Pick<Part, "n" | "title" | "state">): string =>
  `- ${p.state === "dropped" ? t("**{n}** {title} (dropped)", { n: p.n, title: p.title }) : p.state === "fixed" ? t("**{n}** {title} (fixed)", { n: p.n, title: p.title }) : p.state === "listed" ? t("**{n}** {title} (follow-up)", { n: p.n, title: p.title }) : `**${p.n}** ${p.title}`}`;

/** A plan of more lines than this is folded under its heading. */
export const PLAN_OPEN_LINES = 8;

/** Model text in a comment: no mention pings anyone and no HTML is rendered. */
const plain = (s: string): string => s.replace(/(?<![\w`])@(?=[A-Za-z0-9])/g, "").replace(/</g, "&lt;");

/** The plan section: its heading, and the plan folded under it when it is long. */
export function planSection(p: ViewPlan): string {
  const head = t("Plan, revision {rev} (size {size})", { rev: p.rev, size: p.plan.size });
  const lines = planLines(p.plan, { approach: t("Approach"), files: t("Files to change"), tests: t("Tests"), risks: t("Risks and open choices"), size: t("Size") }).slice(0, -1).map(plain);
  if (lines.length <= PLAN_OPEN_LINES) return [`**${head}:**`, ...lines].join("\n");
  return [`<details><summary>${head}</summary>`, "", ...lines, "", "</details>"].join("\n");
}


// The comment names the car, not the minutes left: it is edited when the PR moves to another car, not as CI runs.
function queueLine(q: NonNullable<View["queue"]>): string {
  if (q.car) return t("In car {index} of the merge train.", { index: q.car.index + (q.car.pr ? ` (#${q.car.pr.number})` : "") });
  if (q.batch !== null) return t("In merge batch {batch}.", { batch: q.batch });
  return q.place <= QUEUE_EXACT ? t("Place {place} in the merge queue.", { place: q.place }) : t("In the merge queue.");
}

function peopleLine(p: View["people"]): string | null {
  // One clause per person, naming each role they hold in order: "Started and approved by a, held by b."
  const roles: [string, string | null | undefined][] = [
    [t("started"), p.startedBy], [t("approved"), p.approvedBy], [t("held"), p.heldBy], [t("answered"), p.answeredBy],
  ];
  const byLogin = new Map<string, string[]>();
  for (const [role, login] of roles) if (login) byLogin.set(login, [...(byLogin.get(login) ?? []), role]);
  if (!byLogin.size) return null;
  const list = (xs: string[]): string => (xs.length === 1 ? xs[0]! : t("{list} and {last}", { list: xs.slice(0, -1).join(", "), last: xs.at(-1)! }));
  const line = [...byLogin].map(([login, rs]) => t("{roles} by {login}", { roles: list(rs), login })).join(", ");
  return `${line.charAt(0).toUpperCase()}${line.slice(1)}.`;
}

/**
 * The comment for a view. `slug`: the name the app is mentioned by (no `@`), null when unknown; `base`: the dashboard's
 * address. No logins are mentioned: an edit notifies nobody. `line` is what the comment says except the dashboard link and the commands line, so the comment is edited exactly when that text changes;
 * the commands line goes out with the next edit.
 */
export function statusText(v: View, o: { slug: string | null; base: string | null }): StatusText {
  // The state as its headline (view.ts): without the runner, counts in parentheses or what ends the wait, which live on the item
  // page, so the comment is not edited at every check that settles. A state whose headline is only its label prints the label once.
  const out: string[] = [v.headline === `${v.label}.` ? `**${v.label}.**` : `**${v.label}.** ${v.headline}`];
  const people = peopleLine(v.people);
  if (people) out.push(people);
  if (v.queue) out.push(queueLine(v.queue));
  if (v.parts.length) out.push([t("Parts:"), ...v.parts.map(partLine)].join("\n"));
  if (v.plan) out.push(planSection(v.plan));
  // A proposal of a message sent off GitHub quotes that message, which is not public.
  if (v.question && !v.question.offGithub) {
    const q = [`**${t("Question:")}** ${v.question.text}`];
    if (o.slug && v.question.yesRuns.length) q.push(t("Reply `@{slug} yes` to run: {commands}.", { slug: o.slug, commands: v.question.yesLine }));
    else if (o.slug) q.push(t("Reply to `@{slug}` with what to do.", { slug: o.slug }));
    for (const x of v.question.options) q.push(`- ${x.label}`);
    out.push(q.join("\n"));
  }
  const main = out.join("\n\n");
  const commands = o.slug ? skillsForView(v) : [];
  const last = commands.length ? t("Take actions (reply `@{slug} <command>`): {commands}", { slug: o.slug!, commands: commands.map((c) => `\`${c}\``).join(", ") }) : null;
  const link = o.base ? `\n\n${t("Details for maintainers: {link}", { link: `[${t("this item")}](${o.base}${itemPath(v.item.repo, v.item.number)})` })}` : "";
  return { line: main, body: `${main}${link}${last ? `\n\n${last}` : ""}\n\n${MARKER}` };
}
