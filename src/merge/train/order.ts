// The order of a closed car's PRs and its split into stacked layers: a red-main PR first and alone, then the queue's rank, clean PRs
// before resolved ones, so a failure holds back as few PRs as possible. Pure.
import type { CloseOn, Waiting } from "./types.ts";

/** A burst splits into layers once it holds more than this many layer targets. */
export const SPLIT_OVER = 1.5;

/** `items` cut into `m` consecutive parts whose sizes differ by at most one, the larger ones first; no empty part. */
function evenParts<T>(items: readonly T[], m: number): T[][] {
  const parts = Math.max(1, Math.min(m, items.length));
  const base = Math.floor(items.length / parts), extra = items.length % parts;
  const out: T[][] = [];
  let at = 0;
  for (let i = 0; i < parts; i++) {
    const size = base + (i < extra ? 1 : 0);
    out.push(items.slice(at, at + size));
    at += size;
  }
  return out.filter((p) => p.length > 0);
}

/**
 * The layers of a closed car, bottom first, each non-empty. A red-main PR is a layer of its own at the bottom. Resolved PRs go into
 * the last layer. A close on quiet time with more than 1.5 × `layer` PRs splits evenly into at most `freeSlots` layers of about
 * `layer` PRs; a close on the hold limit does not split. PRs that do not fit (a red-main layer took the only free slot, or a second
 * red-main PR) are left out and stay in the queue for the next car.
 */
export function orderLayers(waiting: readonly Waiting[], o: { on: CloseOn; layer: number; freeSlots: number }): Waiting[][] {
  const slots = Math.max(1, o.freeSlots);
  const red = waiting.find((w) => w.redMain !== null);
  const layers: Waiting[][] = red ? [[red]] : [];
  const rest = waiting.filter((w) => w.redMain === null);
  const room = slots - layers.length;
  if (!rest.length || room < 1) return layers;
  const clean = rest.filter((w) => w.resolution === null);
  const resolved = rest.filter((w) => w.resolution !== null);
  const layer = Math.max(1, o.layer);
  const m = o.on === "quiet" && rest.length > SPLIT_OVER * layer ? Math.min(room, Math.ceil(rest.length / layer)) : 1;
  if (m === 1) return [...layers, [...clean, ...resolved]];
  const even = evenParts([...clean, ...resolved], m);
  // Resolved PRs build on the tip of the clean layers: when they overflow the last even part, they take the last layer alone.
  if (resolved.length <= even[even.length - 1]!.length) return [...layers, ...even];
  return [...layers, ...(clean.length ? evenParts(clean, m - 1) : []), resolved];
}
