// What of a reply's parts has a place on the page.
import type { StoredDocument } from "./engine/stored";
import type { MessagePart } from "./engine/types";

export type DocumentFor = (step: string, id?: string) => Pick<StoredDocument, "step" | "id" | "from"> | undefined;

/** A part and its place in the reply. */
export interface ShownPart { index: number; part: MessagePart }

/**
 * Some models send an empty line as text in the middle of their thinking, or think of nothing at all. That is no
 * answer and no thought: the thinking goes on in the line that it has.
 */
export function shownParts(parts: readonly MessagePart[], documentFor?: DocumentFor, reply?: string): ShownPart[] {
  const shown: ShownPart[] = [];
  parts.forEach((part, index) => {
    if ((part.type === "text" || part.type === "reasoning") && !part.text.trim()) return;
    if (part.type === "tool" && part.name.startsWith("document_")) {
      const saved = documentFor?.(part.callId, part.output?.text);
      // The document itself records the change, even if its acknowledgement was lost.
      if (saved && (saved.step === part.callId || part.state === "output-available")) {
        part = { type: "tool", callId: part.callId, input: {}, state: "output-available",
          name: saved.from === reply ? "document_create" : "document_edit", output: { text: saved.id } };
      }
    }
    const last = shown.at(-1);
    if (part.type === "reasoning" && last?.part.type === "reasoning") {
      shown[shown.length - 1] = { index: last.index, part: { ...last.part, text: `${last.part.text}\n\n${part.text}`, ms: last.part.ms + part.ms } };
    } else shown.push({ index, part });
  });
  return shown;
}
