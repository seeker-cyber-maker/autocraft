// The chat box: sends the typed text as one request for the named items and shows the confirmation line, or what was understood when nothing ran.
// Every surface sends the same request (design 7.3); this box has no logic of its own.
import { useId, useState, type FormEvent, type KeyboardEvent } from "react";
import { PaperPlaneRightIcon } from "@phosphor-icons/react";
import { t } from "../../../../../src/i18n/index.ts";
import type { ItemKey, ItemResponse } from "../../../api/v2";
import { useRequest } from "../../../lib/useRequest";
import { Button } from "../../../ui/atoms/Button";
import { Textarea } from "../../../ui/atoms/Textarea";

/**
 * `head` is the pull request head the page showed and `questionId` the question it showed; the server refuses an answer to a question that has moved on.
 * `quick`: commands sent as they are with one press, each as { text, label }.
 */
export function RequestBox({ items, placeholder, label, head, questionId, quick, onDone }: { items: ItemKey[]; placeholder?: string; label?: string; head?: string | null; questionId?: number; quick?: { text: string; label: string }[]; onDone?: (view: ItemResponse | null) => void }) {
  const id = useId();
  const [text, setText] = useState("");
  const req = useRequest({ items, head, ...(questionId !== undefined ? { questionId } : {}) });
  const last = req.sent[req.sent.length - 1];

  const send = async (e?: FormEvent) => {
    e?.preventDefault();
    const body = text.trim();
    if (!body || req.busy || items.length === 0) return;
    const r = await req.send(body);
    // A message waiting for its reading and a note were taken: their reply or delivery follows on the item.
    if (r.ok) setText("");
    onDone?.(r.item);
  };
  const press = async (body: string) => {
    if (req.busy || items.length === 0) return;
    onDone?.((await req.send(body)).item);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void send();
  };
  return (
    <form onSubmit={send} className="flex flex-col gap-2">
      <label htmlFor={id} className="sr-only">{label ?? t("Tell AutoCraft")}</label>
      <div className="flex items-end gap-2">
        <Textarea id={id} rows={2} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={onKey} placeholder={placeholder ?? t("Review, fix-up, merge, hold, or ask")} className="flex-1" />
        <Button type="submit" variant="primary" icon={PaperPlaneRightIcon} loading={req.busy} disabled={!text.trim() || items.length === 0} aria-label={t("Send")}>{t("Send")}</Button>
      </div>
      {quick && quick.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {quick.map((q) => <Button key={q.text} type="button" disabled={req.busy || items.length === 0} onClick={() => void press(q.text)}>{q.label}</Button>)}
        </div>
      )}
      <div role="status" aria-live="polite" className={last?.ok ? "whitespace-pre-line text-sm text-ink/80" : "whitespace-pre-line text-sm text-warn"}>{last?.reply ?? ""}</div>
    </form>
  );
}
