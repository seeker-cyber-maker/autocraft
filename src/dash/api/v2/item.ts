// One item on the new core: view() with the mirror's facts, the open question, and what the reader may do here. The item's
// log (tasks, runs, questions, history) is its own read, GET /api/v2/items/:repo/:n/events. GET /api/v2/items/:repo/:n
import { loadCards } from "../../../data/views/core-items.ts";
import { markNotesRead } from "../../../data/item/index.ts";
import { talkFor } from "../../../runner/core-route.ts";
import { commandsText } from "../../../item/line.ts";
import { view } from "../../../item/view.ts";
import type { ItemKey, Question } from "../../../item/contract.ts";
import { HttpError } from "../../server/util.ts";
import type { Req } from "../../types.ts";
import { needVisible } from "../visible.ts";
import type { Db } from "../../../db/index.ts";
import { mayRunRepo } from "../../repo-access.ts";
import { reader, refOf, veilItem } from "./common.ts";
import type { ItemQuestionShape, ItemResponse } from "./shapes.ts";

export const endText = (e: import("../../../task/contract.ts").RunEnd | null): string | null =>
  !e ? null : e.end === "infra" || e.end === "stopped" || e.end === "fault" ? e.error : e.outcome === "failed" ? e.why : null;

export function questionOf(q: Question): ItemQuestionShape {
  return {
    id: q.id, kind: q.kind, text: q.text, yesRuns: q.recommendation, yesLine: commandsText(q.recommendation), options: q.options, state: q.state, askedAt: q.askedAt,
    answeredBy: q.answer?.by.login ?? null, answerText: q.answer?.text ?? null, withdrawnWhy: q.withdrawn?.why ?? null,
  };
}

export async function get(db: Db, req: Req): Promise<ItemResponse> {
  const number = Number(req.params.n);
  if (!Number.isInteger(number)) throw new HttpError(400, "not an item number");
  return itemResponse(db, req, { repo: req.params.repo!, number });
}

/**
 * POST /api/v2/items/:repo/:n/notes/read: the reader has seen the notes written to them on the item, which leaves their inbox.
 * The pane sends it once a note is in view; reading the item has no side effects.
 */
export async function notesRead(db: Db, req: Req): Promise<{ read: number }> {
  const number = Number(req.params.n);
  if (!Number.isInteger(number)) throw new HttpError(400, "not an item number");
  const repo = req.params.repo!;
  await needVisible(db, req, repo);
  return { read: await markNotesRead(db, { repo, number }, req.user.login, new Date().toISOString()) };
}

/** The item page's response for the reader of `req`; 404 when the repo is not visible to them or the item is not on the core. */
export async function itemResponse(db: Db, req: Req, item: ItemKey): Promise<ItemResponse> {
  await needVisible(db, req, item.repo);
  const v = await view(db, item);
  if (!v) throw new HttpError(404, `no item ${refOf(item)} on the core`);
  const [r, cards, canAct] = await Promise.all([reader(db, req), loadCards(db, [item]), mayRunRepo(req.user, item.repo)]);
  const talk = canAct ? await talkFor(db, req.user.login, item) : null;
  return veilItem(r, { v, card: cards.get(refOf(item)), canAct, talk });
}
