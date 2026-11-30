// What a person's text is before any model reads it, on every surface: a note to people, free-form work or a question, commands
// the parser reads, or text only a model can read. request() goes by it, and the web composer reads the same function to say
// what sending the text does. Pure, and imports nothing that needs Node: the web bundle imports it.
import { noteRecipients } from "./note.ts";
import { askedQuestion, parse, withoutMention } from "./parse.ts";
import type { ItemRef, Parsed } from "./parsed.ts";

/** `do <instructions>` (also `do: …`): free-form work that may push (design 7.2). */
const DO_RE = /^do\b\s*:?\s*(\S[\s\S]*)$/i;

export type Classified =
  /** `@login …` on a surface that takes notes: shown on the item and sent to them; nothing runs. */
  | { kind: "note"; to: string[] }
  | { kind: "parsed"; parsed: Exclude<Parsed, { kind: "ambiguous" }>; items: ItemRef[] }
  | { kind: "do"; instructions: string; form: "push" | "read-only" }
  | { kind: "ambiguous"; parsed: Extract<Parsed, { kind: "ambiguous" }> };

export type ClassifyOptions = {
  /** The app's mention names: a leading `@<slug>` is not part of the text. */
  slug?: string | readonly string[];
  /** The repo the text was written in: bare `#n` references are its items. */
  repo?: string;
  /** Written in an item's chat: text the parser reads as nothing that holds a question mark is a question to the model. */
  chat?: boolean;
  /** The surface takes notes (`@login …`). */
  notes?: boolean;
};

export function classifyText(text: string, o: ClassifyOptions = {}): Classified {
  if (o.notes) {
    const to = noteRecipients(text, o.slug);
    if (to.length) return { kind: "note", to };
  }
  const said = (o.slug ? withoutMention(text, o.slug) : text).trim();
  const question = askedQuestion(said);
  if (question !== null) return { kind: "do", instructions: question, form: "read-only" };
  const free = DO_RE.exec(said);
  if (free) return { kind: "do", instructions: free[1]!.trim(), form: "push" };
  const parsed = parse(said, { ...(o.repo ? { repo: o.repo } : {}) });
  if (parsed.kind !== "ambiguous") return { kind: "parsed", parsed, items: parsed.items ?? [] };
  if (o.chat && !parsed.understood && said.includes("?")) return { kind: "do", instructions: said, form: "read-only" };
  return { kind: "ambiguous", parsed };
}
