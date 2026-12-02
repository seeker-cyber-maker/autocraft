// A structured request for one registry entry (an agent's run_skill, the CLI's `skill`): the commands it applies, in the same
// shapes the parser reads from the equivalent words (commandsOf in request.ts), and the text the item's history records for it.
// Instructions are passed on as given; nothing here reads them for command words.
import { t } from "../i18n/index.ts";
import { availableEntries, entryNamed, type RegistryEntry } from "../skills/registry.ts";
import type { Command } from "./contract.ts";
import { COMMAND_TEXT_MAX, WEIGHT_MAX, WEIGHT_MIN, WEIGHT_WORDS, type WeightWord } from "./parsed.ts";
import { readClose } from "./parse.ts";

export type SkillArgs = { instructions?: string; parts?: readonly number[]; approveMerge?: boolean };

export type SkillCommands = { ok: true; entry: RegistryEntry; commands: Command[]; text: string } | { ok: false; line: string };

/** The entries that take a merge approval on top of what they do: the approval turns them into their `and merge` sequence. */
const MERGEABLE = new Set(["review", "fix-up", "fix", "implement", "review and implement", "plan", "review and plan"]);

/** The names run_skill accepts: the runnable entries, in registry order. */
export const runnableSkillNames = (): string[] => availableEntries().map((e) => e.name);

/** The commands `name` runs with `a` on an item of `repo`, or why it cannot run. */
export function skillCommands(name: string, a: SkillArgs, repo: string): SkillCommands {
  const no = (line: string): SkillCommands => ({ ok: false, line });
  const e = entryNamed(name);
  if (!e) return no(t("{name} is not a skill. Skills: {names}.", { name, names: runnableSkillNames().join(", ") }));
  if (!e.available) return no(t("{name} is not available yet.", { name: e.name }));
  const words = a.instructions?.trim() || undefined;
  if (words && words.length > COMMAND_TEXT_MAX) return no(t("The instructions are longer than {n} characters.", { n: COMMAND_TEXT_MAX }));
  const parts = a.parts?.length ? [...new Set(a.parts)] : undefined;
  if (parts?.some((n) => !Number.isSafeInteger(n) || n < 1)) return no(t("Part numbers are whole numbers from 1."));
  if (words && !e.takes.some((x) => x !== "parts")) return no(t("{name} takes no instructions.", { name: e.name }));
  if (parts && !e.takes.includes("parts")) return no(t("{name} takes no part numbers.", { name: e.name }));
  const merge = a.approveMerge === true;
  if (merge && !e.approvesMerge && !MERGEABLE.has(e.name)) return no(t("{name} does not take a merge approval.", { name: e.name }));
  const approved = merge || e.approvesMerge;

  const out: Command[] = [];
  const doWords = (): void => { if (words) out.push({ word: "do", instructions: words, form: "push" }); };
  const mergeAfter = (): void => { if (approved) out.push({ word: "merge", fullReview: false }); };
  switch (e.id) {
    case "review": case "review and merge":
      out.push(approved ? { word: "merge", fullReview: true } : { word: "review" });
      break;
    case "merge":
      out.push({ word: "merge", fullReview: false });
      doWords();
      break;
    case "fix-up": case "fix-up and merge": case "fix":
      if (e.id === "fix" && !parts && !words) out.push({ word: "fix", parts: null });
      else if (e.id !== "fix" || parts) out.push({ word: "fix", parts: parts ?? null });
      mergeAfter();
      doWords();
      break;
    case "implement": case "implement and merge": case "review and implement":
      out.push({ word: "implement", thenMerge: approved, ...(e.id === "review and implement" ? { reviewFirst: true as const } : {}), ...(words ? { instructions: words } : {}) });
      break;
    case "drop":
      if (!parts) return no(t("drop needs the numbers of the parts to leave out."));
      for (const n of parts) out.push({ word: "drop", part: n });
      break;
    case "ask-author":
      out.push({ word: "ask-author", ...(words ? { words } : {}) });
      break;
    case "close": {
      if (!words) { out.push({ word: "close" }); break; }
      const reason = readClose(`close ${words}`);
      if (!reason) return no(t("A close reason is completed, not planned, or duplicate of <item>."));
      out.push({ word: "close", reason: reason.as === "duplicate" ? { as: "duplicate", of: { repo: reason.of.repo?.split("/").pop() ?? repo, number: reason.of.number } } : { as: reason.as } });
      break;
    }
    case "weight": {
      const w = words?.toLowerCase().replace(/^weight\s+/, "");
      const weight = w && Object.hasOwn(WEIGHT_WORDS, w) ? WEIGHT_WORDS[w as WeightWord] : w && /^\d{1,2}$/.test(w) ? Number(w) : NaN;
      if (!(weight >= WEIGHT_MIN && weight <= WEIGHT_MAX)) return no(t("A weight is urgent, high, low or a number from {min} to {max}.", { min: WEIGHT_MIN, max: WEIGHT_MAX }));
      out.push({ word: "weight", weight });
      break;
    }
    case "autorepin":
      out.push(words ? { word: "autorepin", target: words } : { word: "autorepin" });
      break;
    case "update":
      out.push({ word: "update" });
      doWords();
      break;
    case "ignore":
      if (!words) return no(t("ignore needs the pull request to stop waiting for."));
      out.push({ word: "ignore", target: words });
      break;
    case "backlog": case "hold": case "resume": case "take": case "release":
      out.push({ word: e.id });
      break;
    case "ask": case "do":
      if (!words) return no(t("{name} needs your words.", { name: e.name }));
      out.push({ word: "do", instructions: words, form: e.id === "ask" ? "read-only" : "push" });
      break;
    // As planCommands reads the same words: plan's instructions change the issue's current plan, and with none it reviews the
    // issue first; the review-first sequences always review first.
    case "plan": case "review and plan": case "review and plan and merge":
      out.push({
        word: "plan", ...(e.id !== "plan" || !words ? { reviewFirst: true as const } : {}), ...(words ? { instructions: words } : {}), ...(approved ? { thenMerge: true as const } : {}),
      });
      break;
  }
  if (!out.length) return no(t("{name} runs nothing here.", { name: e.name }));
  const text = `${e.name}${merge && !e.approvesMerge ? " and merge" : ""}${parts ? ` ${parts.join(", ")}` : ""}${words ? `: ${words}` : ""}`;
  return { ok: true, entry: e, commands: out, text };
}
