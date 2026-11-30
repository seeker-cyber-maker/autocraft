// The status comment of a started item, rendered from view() (design 7.3, 8.3): one comment per item, edited when its
// `line` changes. Pure; the write is in write.ts. A change of the place in the merge queue past QUEUE_EXACT does not change
// the line, so a merge or a new batch edits only the items near the front.
import { t } from "../i18n/index.ts";
import { itemPath } from "../../web/src/lib/links.ts";
import type { Part, View } from "../item/contract.ts";

export const MARKER = "<!-- autocraft:pr-status -->";
/** Places up to this one show as a number; the others show as "in the merge queue". */
export const QUEUE_EXACT = 10;

export type StatusText = { line: string; body: string };

export const partLine = (p: Pick<Part, "n" | "title" | "state">): string =>
  `- ${p.state === "dropped" ? t("**{n}** {title} (dropped)", { n: p.n, title: p.title }) : p.state === "fixed" ? t("**{n}** {title} (fixed)", { n: p.n, title: p.title }) : p.state === "listed" ? t("**{n}** {title} (follow-up)", { n: p.n, title: p.title }) : `**${p.n}** ${p.title}`}`;

function queueLine(q: NonNullable<View["queue"]>): string {
  if (q.batch !== null) return t("In merge batch {batch}.", { batch: q.batch });
  return q.place <= QUEUE_EXACT ? t("Place {place} in the merge queue.", { place: q.place }) : t("In the merge queue.");
}

function peopleLine(p: View["people"]): string | null {
  const bits = [
    p.startedBy ? t("Started by {login}", { login: p.startedBy }) : null,
    p.approvedBy ? t("approved by {login}", { login: p.approvedBy }) : null,
    p.heldBy ? t("held by {login}", { login: p.heldBy }) : null,
    p.answeredBy ? t("answered by {login}", { login: p.answeredBy }) : null,
  ].filter((x): x is string => x !== null);
  return bits.length ? `${bits.join(", ")}.` : null;
}

/**
 * The comment for a view. `slug`: the name the app is mentioned by (no `@`), null when unknown; `base`: the dashboard's
 * address. No logins are mentioned: an edit notifies nobody. `line` is everything the comment says except the dashboard link,
 * so the comment is edited exactly when its text changes.
 */
export function statusText(v: View, o: { slug: string | null; base: string | null }): StatusText {
  // The state as its headline (view.ts): without the runner, counts in parentheses or what ends the wait, which live on the item
  // page, so the comment is not edited at every check that settles. A state whose headline is only its label prints the label once.
  const out: string[] = [v.headline === `${v.label}.` ? `**${v.label}.**` : `**${v.label}.** ${v.headline}`];
  const people = peopleLine(v.people);
  if (people) out.push(people);
  if (v.queue) out.push(queueLine(v.queue));
  if (v.parts.length) out.push([t("Parts:"), ...v.parts.map(partLine)].join("\n"));
  if (v.question) {
    const q = [`**${t("Question:")}** ${v.question.text}`];
    if (o.slug && v.question.yesRuns.length) q.push(t("Reply `@{slug} yes` to run: {commands}.", { slug: o.slug, commands: v.question.yesLine }));
    else if (o.slug) q.push(t("Reply to `@{slug}` with what to do.", { slug: o.slug }));
    for (const x of v.question.options) q.push(`- ${x.label}`);
    out.push(q.join("\n"));
  }
  const line = out.join("\n\n");
  const link = o.base ? `\n\n${t("Details for maintainers: {link}", { link: `[${t("this item")}](${o.base}${itemPath(v.item.repo, v.item.number)})` })}` : "";
  return { line, body: `${line}${link}\n\n${MARKER}` };
}
