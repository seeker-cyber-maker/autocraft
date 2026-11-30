// The dashboard's side of the core v2 request path (design 7.3): the text a person typed goes to the same request() as GitHub,
// Discord and the agent, and the reply is its result with the item's page. POST /api/v2/request, GET /api/v2/enabled
import { request } from "../../../commands/request.ts";
import { COMMAND_TEXT_MAX } from "../../../commands/parsed.ts";
import type { Request } from "../../../commands/contract.ts";
import type { ItemKey } from "../../../item/contract.ts";
import { setting, SETTINGS } from "../../../data/control/index.ts";
import { mentionNames } from "../../../github/slugs.ts";
import { HttpError } from "../../server/util.ts";
import type { Req } from "../../types.ts";
import { needVisible } from "../visible.ts";
import type { Db } from "../../../db/index.ts";
import { itemResponse } from "./item.ts";
import type { RequestReply, V2Enabled } from "./shapes.ts";

/** Selected rows in one request. */
const ITEMS_MAX = 100;

export async function enabled(db: Db): Promise<V2Enabled> {
  return { on: SETTINGS.coreV2.read(await setting(db, SETTINGS.coreV2.name)) };
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

function itemOf(v: unknown): ItemKey {
  const o = obj(v);
  if (typeof o.repo === "string" && o.repo && Number.isInteger(o.number) && (o.number as number) > 0) return { repo: o.repo, number: o.number as number };
  throw new HttpError(400, "each item is { repo, number }");
}

/** The request the body describes; the selected items must be visible to the sender. */
async function requestOf(db: Db, req: Req): Promise<Request> {
  const body = obj(req.json);
  const text = body.text;
  if (typeof text !== "string" || !text.trim()) throw new HttpError(400, "text is required");
  if (text.length > COMMAND_TEXT_MAX) throw new HttpError(400, `text is longer than ${COMMAND_TEXT_MAX} characters`);
  const raw = body.items ?? [];
  if (!Array.isArray(raw)) throw new HttpError(400, "items is a list");
  if (raw.length > ITEMS_MAX) throw new HttpError(400, `at most ${ITEMS_MAX} items`);
  const items = raw.map(itemOf);
  for (const repo of new Set(items.map((i) => i.repo))) await needVisible(db, req, repo);
  const head = typeof body.head === "string" && /^[0-9a-f]{7,64}$/i.test(body.head) ? body.head : undefined;
  const questionId = Number.isInteger(body.questionId) ? (body.questionId as number) : undefined;
  return {
    actor: { login: req.user.login, githubId: null },
    on: items.length === 1 ? items[0]! : null,
    items,
    text,
    via: "dashboard",
    ...(head ? { head } : {}),
    ...(questionId !== undefined ? { questionId } : {}),
  };
}

export async function send(db: Db, req: Req): Promise<RequestReply> {
  const r = await requestOf(db, req);
  // The dashboard shows a late reply on the item, takes notes, and its sender waits for the outcome; one open item is its chat.
  const result = await request(db, r, {
    canWrite: (repo) => req.user.canWrite(repo), slug: await mentionNames(db), replyLater: true, notes: true, chatItem: r.on !== null, refuseWithoutRunner: true,
  });
  const named = result.kind === "applied" ? result.items.map((i) => i.item) : r.items;
  const one = named.length === 1 ? named[0]! : null;
  const item = one ? await itemResponse(db, req, one).catch((e) => (e instanceof HttpError ? null : Promise.reject(e))) : null;
  return { result, item };
}
