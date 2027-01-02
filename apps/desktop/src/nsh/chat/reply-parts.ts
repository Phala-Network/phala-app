// What of a reply's parts has a place on the page.
import type { MessagePart, ToolPart } from "./engine/types";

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

/** A step that an app did in a chat that was taken over from it. */
export const isOthersStep = ({ name, error }: ToolPart) => !error && !name.startsWith("folder_") && !["run_command", "write_file", "edit_file", "give_file"].includes(name);

const isWork = (part: MessagePart | undefined): part is ToolPart => part?.type === "tool" && !isOthersStep(part);

/** What has a row of its own in the reply. `work`: the steps in a folder, or on the computer, that follow one another, with the thoughts around them. */
export interface ReplyRow extends ShownPart { work?: readonly ShownPart[] }

export function replyRows(shown: readonly ShownPart[]): ReplyRow[] {
  const rows: ReplyRow[] = [];
  for (const item of shown) {
    const { part } = item, last = rows.at(-1);
    const steps = last?.work?.findLast(({ part }) => part.type === "tool")?.part;
    const goesOn = steps ? part.type === "reasoning" || (isWork(part) && isFolderStep(part) === isFolderStep(steps)) : isWork(part) && last?.part.type === "reasoning";
    if (last && goesOn) rows[rows.length - 1] = { ...last, work: [...last.work ?? [last], item] };
    else rows.push(isWork(part) ? { ...item, work: [item] } : item);
  }
  return rows;
}
