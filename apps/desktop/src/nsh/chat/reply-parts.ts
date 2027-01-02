// What of a reply's parts has a place on the page.
import { unreadLinks } from "./engine/links";
import type { MessagePart } from "./engine/types";

/** A part and its place in the reply. */
export interface ShownPart { index: number; part: MessagePart }

/**
 * Some models send an empty line as text in the middle of their thinking, or think of nothing at all. That is no
 * answer and no thought: the thinking goes on in the line that it has.
 */
export function shownParts(parts: readonly MessagePart[], requested: readonly string[] = []): ShownPart[] {
  const shown: ShownPart[] = [];
  parts.forEach((part, index) => {
    if ((part.type === "text" || part.type === "reasoning") && !part.text.trim()) return;
    // notLinked has no address. Only a later successful read of the requested pages resolves it.
    if (part.type === "page" && part.error === "notLinked" && requested.length) {
      const read = parts.slice(index + 1).filter((later) => later.type === "page" && later.read);
      if (!unreadLinks(requested, read).length) return;
    }
    const last = shown.at(-1);
    if (part.type === "reasoning" && last?.part.type === "reasoning") {
      shown[shown.length - 1] = { index: last.index, part: { ...last.part, text: `${last.part.text}\n\n${part.text}`, ms: last.part.ms + part.ms } };
    } else shown.push({ index, part });
  });
  return shown;
}
