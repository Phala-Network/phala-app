// What of a reply's parts has a place on the page.
import type { AssistantMessage, MessagePart, ToolPart } from "./engine/types";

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

/** What has a row of its own in the reply. `work`: a thought, or the steps in a folder or on the computer that follow one another, with the thoughts around them. */
export interface ReplyRow extends ShownPart { work?: readonly ShownPart[] }

export function replyRows(shown: readonly ShownPart[]): ReplyRow[] {
  const rows: ReplyRow[] = [];
  let work: ShownPart[] | undefined;
  /** Where the steps of `work` are, once it has one. */
  let place: "folder" | "computer" | undefined;
  for (const item of shown) {
    const { part } = item;
    const at = !isWork(part) ? undefined : isFolderStep(part) ? "folder" : "computer";
    if (!at && part.type !== "reasoning") { rows.push(item); work = undefined; continue; }
    if (!work || (at && place && at !== place)) {
      rows.push({ ...item, work: work = [] });
      place = undefined;
    }
    work.push(item);
    place ??= at;
  }
  return rows;
}

export const hasFailed = ({ error, output }: ToolPart) => Boolean(error || output?.killed || output?.exit);

/** How the work of a reply ended where it did not end well, and the place of its last step. Nothing while it goes on: the model may still get over it. */
export function workEnd({ parts, status, run }: Pick<AssistantMessage, "parts" | "status" | "run">): { index: number; how: "stopped" | "failed" | "unfinished" } | undefined {
  const index = parts.findLastIndex(isWork), last = parts[index];
  const stopped = status === "stopped" || run.state === "cancelling";
  if (!isWork(last) || (status === "streaming" && !stopped)) return undefined;
  const isOpen = last.state === "input-available";
  // Who stops the words after it has the work.
  if (stopped && (isOpen || !parts.slice(index + 1).some((part) => part.type === "text" && part.text.trim()))) return { index, how: "stopped" };
  return hasFailed(last) ? { index, how: "failed" } : isOpen ? { index, how: "unfinished" } : undefined;
}
