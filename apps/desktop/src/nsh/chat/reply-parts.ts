// What of a reply's parts has a place on the page.
import type { Message, MessagePart, ToolPart } from "./engine/types";

/** A part and its place in the reply. */
export interface ShownPart { index: number; part: MessagePart }

/**
 * Some models send an empty line as text in the middle of their thinking, or think of nothing at all. That is no
 * answer and no thought: the thinking goes on in the line that it has.
 */
export function shownParts(parts: readonly MessagePart[]): ShownPart[] {
  const shown: ShownPart[] = [];
  parts.forEach((part, index) => {
    if ((part.type === "text" || part.type === "reasoning") && !part.text.trim()) return;
    const last = shown.at(-1);
    if (part.type === "reasoning" && last?.part.type === "reasoning") {
      shown[shown.length - 1] = { index: last.index, part: { ...last.part, text: `${last.part.text}\n\n${part.text}`, ms: last.part.ms + part.ms } };
    } else shown.push({ index, part });
  });
  return shown;
}

/** A step in a folder of the user's computer. Every device shows it, also those without access to folders. */
export const isFolderStep = (part: MessagePart | undefined): part is ToolPart => part?.type === "tool" && part.name.startsWith("folder_");

/** Whether a reply changed a file there, or may have. */
export const changedFiles = ({ parts }: Message) => parts.some((part) => isFolderStep(part) && part.name === "folder_edit" && (!part.error || Boolean(part.output?.text?.startsWith("Could not verify"))));

/** What has a row of its own in the reply. `work`: the steps in a folder that follow one another, with the thoughts between them. */
export interface ReplyRow extends ShownPart { work?: readonly ShownPart[] }

export function replyRows(shown: readonly ShownPart[]): ReplyRow[] {
  const rows: ReplyRow[] = [];
  for (const item of shown) {
    if (!isFolderStep(item.part)) { rows.push(item); continue; }
    const before = rows.findLastIndex(({ part }) => part.type !== "reasoning");
    const work = rows[before]?.work;
    if (work) rows.splice(before, rows.length, { ...rows[before]!, work: [...work, ...rows.slice(before + 1), item] });
    else rows.push({ ...item, work: [item] });
  }
  return rows;
}
