// The agent's side of the core v2 request path (design 7.3): `command` sends the same request() as GitHub, Discord and the
// dashboard, and `get_item` and `my_items` return the same view() as data. Used only while core_v2 is on; imports nothing from
// src/workflow.
import { request } from "../../commands/request.ts";
import type { Request, RequestResult } from "../../commands/contract.ts";
import { openQuestionsFor, itemsOfLogin, unreadNotes } from "../../data/item/index.ts";
import { view, views } from "../../item/view.ts";
import { itemId, type ItemKey, type View } from "../../item/contract.ts";
import { loadItems } from "../../data/mirror/index.ts";
import { loadQuiet } from "../../data/security/index.ts";
import type { Db } from "../../db/index.ts";
import { t } from "../../i18n/index.ts";
import { historyFor } from "../api/v2/common.ts";
import { visibleTo } from "../api/visible.ts";
import type { User } from "../types.ts";

const refOf = (k: ItemKey): string => `${k.repo}#${k.number}`;

/** A view as the data an agent reads: the fields every surface shows, with the open question and what a yes runs. */
export function viewData(v: View, staff = false): Record<string, unknown> {
  return {
    item: refOf(v.item), kind: v.kind, state: v.label, line: v.line, delayed: v.delayed, goal: v.goal, fullReview: v.fullReview, weight: v.weight,
    people: v.people,
    question: v.question ? { id: v.question.id, kind: v.question.kind, text: v.question.text, yes: v.question.yesLine, options: v.question.options } : null,
    parts: v.parts, task: v.task, queue: v.queue, link: v.link ? refOf(v.link) : null,
    history: historyFor(v.history, staff).slice(-10),
  };
}

/** `get_item`: the view, or null when AutoCraft has no row for the item. A quiet item shows a viewer its state only. */
export async function getItemV2(db: Db, user: User, item: ItemKey): Promise<{ header: string; data: Record<string, unknown> } | null> {
  const v = await view(db, item);
  const ref = refOf(item);
  if (!v) return null;
  const staff = user.role === "operator" || user.role === "maintainer";
  if (!staff && (await loadQuiet(db, [ref])).has(ref)) return { header: `${ref}: ${v.label}`, data: { item: ref, kind: v.kind, state: v.label } };
  const ask = v.question ? ` ${t("{ref} waits for an answer. Show your user the recommendation; send \"yes\" with command only if they agree, or what they want instead.", { ref })}` : "";
  return { header: `${ref}: ${v.line}${ask}`, data: viewData(v, staff) };
}

/** `my_items`: the open questions addressed to the user, the notes to them they have not read, and the user's own open items, newest first. */
export async function myItemsV2(db: Db, user: User): Promise<{ header: string; data: Record<string, unknown> }> {
  const [asked, noteRows] = await Promise.all([openQuestionsFor(db, user.login), visibleTo(db, user).then((repos) => unreadNotes(db, user.login, repos))]);
  const keys = await itemsOfLogin(db, user.login, ["idle", "working", "waiting", "asking", "parked"], 500);
  const [askedViews, openViews] = await Promise.all([views(db, asked.map((q) => ({ repo: q.item.repo, number: q.item.number }))), views(db, keys)]);
  const login = user.login.toLowerCase();
  const mine = [...openViews.values()].filter((v) => v.label !== "Not started" && [v.people.startedBy, v.people.approvedBy, v.people.heldBy].some((p) => p?.toLowerCase() === login));
  const titles = await loadItems(db, [...askedViews.values(), ...mine].map((v) => v.item), "card");
  const row = (v: View) => ({ item: refOf(v.item), title: titles.get(itemId(v.item))?.title ?? null, state: v.label, line: v.line, weight: v.weight });
  const notes = noteRows.slice(0, 25).map((x) => ({ item: refOf(x.item), from: x.from, text: x.text, at: x.at }));
  const data = { mine: mine.slice(0, 25).map(row), mineTotal: mine.length, askedOfYou: [...askedViews.values()].map(row), notesToYou: notes, notesTotal: noteRows.length };
  const n = data.askedOfYou.length;
  const noted = noteRows.length ? ` ${noteRows.length === 1 ? t("1 unread note to your user.") : t("{n} unread notes to your user.", { n: noteRows.length })}` : "";
  return { header: `${n} item${n === 1 ? "" : "s"} waiting for your user's answer; ${data.mine.length} of their ${mine.length} open items.${noted}`, data };
}

/** `command`: the same request() as every other surface. `question`: the id get_item gave with the recommendation your user read. */
export async function sendCommandV2(db: Db, user: User, o: { item: ItemKey; text: string; question?: number }): Promise<string> {
  const req: Request = {
    actor: { login: user.login, githubId: null },
    on: o.item,
    items: [],
    text: o.text,
    via: "agent",
    ...(o.question !== undefined ? { questionId: o.question } : {}),
  };
  // A tool call has no channel for a later answer: the agent waits for the reading. Its sender waits for the outcome.
  const result: RequestResult = await request(db, req, { canWrite: (repo) => user.canWrite(repo), refuseWithoutRunner: true });
  if (result.kind !== "applied") return result.line;
  return result.items.map((r) => (r.ok && r.view.line && !r.line.includes(r.view.line) ? `${r.line}\n${r.view.line}` : r.line)).join("\n");
}
