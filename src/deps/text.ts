// What a PR's own text says it depends on (design 2.6, src/deps/links.ts): references to PRs of other tracked repos right after
// words such as "depends on", outside comments, code and quotes. Pure.
import type { ItemKey } from "../item/contract.ts";
import { parsePrRef } from "../task/kinds/repin-manifest.ts";
import { trackedDep } from "../owners.ts";

const keyOf = (k: ItemKey): string => `${k.repo}#${k.number}`;

/** Words that say a PR needs another one first; the references right after them are what it waits on. */
const NEEDS_WORDS = String.raw`depends\s+on|depend\s+on|dependent\s+on|needs|requires|blocked\s+by|built\s+on`;
const REF_TEXT = String.raw`(?:https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/pull\/\d+|(?:[A-Za-z0-9-]+\/)?[A-Za-z0-9][A-Za-z0-9._-]*#\d+)`;
export const NEEDS = new RegExp(String.raw`\b(?:${NEEDS_WORDS})\b`, "i");
/** Whether a text has a word that says a PR needs another one: only then can it name a dependency (bodyRefs). */
export const namesDependency = (body: string | null): boolean => !!body && NEEDS.test(body);
/** A keyword, then at once one reference, or several joined by commas, `and` or `&`. */
const NEEDS_REFS = new RegExp(String.raw`\b(?:${NEEDS_WORDS})\b:?\s+(${REF_TEXT}(?:\s*(?:,|&|\band\b)\s*${REF_TEXT})*)`, "gi");
const REF = new RegExp(REF_TEXT, "g");

/** The text a person wrote as their own: HTML comments (templates), fenced and inline code, and quoted lines are left out. */
export function ownText(body: string): string {
  return body.replace(/<!--[\s\S]*?(?:-->|$)/g, " ")
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[^\n]*$|(?![\s\S]))/gm, " ")
    .replace(/`[^`\n]*`/g, " ")
    .split("\n").filter((l) => !/^\s*>/.test(l)).join("\n");
}

/**
 * The items of other tracked repos a PR's text says it depends on (`depends on owner/name#12`, `needs name#3`, a PR link):
 * only references right after such words, outside comments, code and quotes. The caller keeps only those that are PRs.
 */
export function bodyRefs(body: string, self: string, tracked: readonly string[]): ItemKey[] {
  const out = new Map<string, ItemKey>();
  for (const m of ownText(body).matchAll(NEEDS_REFS)) {
    for (const r of m[1]!.matchAll(REF)) {
      const ref = parsePrRef(r[0]);
      const k = ref ? trackedDep(tracked, ref) : null;
      if (k && k.repo !== self) out.set(keyOf(k), k);
    }
  }
  return [...out.values()];
}
