// What of a reply's parts has a place on the page.
import { unreadLinks } from "./engine/links";
import type { StoredDocument } from "./engine/stored";
import type { AssistantMessage, MessagePart, PagePart, ToolPart } from "./engine/types";

export type DocumentFor = (step: string, id?: string) => Pick<StoredDocument, "step" | "id" | "from"> | undefined;

/** A part and its place in the reply. */
export interface ShownPart { index: number; part: MessagePart }

/**
 * Some models send an empty line as text in the middle of their thinking, or think of nothing at all. That is no
 * answer and no thought: the thinking goes on in the line that it has.
 */
export function shownParts(parts: readonly MessagePart[], { documentFor, reply, requested = [] }: { documentFor?: DocumentFor; reply?: string; requested?: readonly string[] } = {}): ShownPart[] {
  const shown: ShownPart[] = [];
  const latest = new Map<string, number>();
  let target = "";
  parts.forEach((part, index) => {
    if ((part.type === "text" || part.type === "reasoning") && !part.text.trim()) return;
    if (part.type === "tool" && documentFor) {
      const saved = documentFor(part.callId, part.name.startsWith("document_") ? part.output?.text : undefined);
      // The document itself records the change, even if its acknowledgement was lost.
      if (saved && (saved.step === part.callId || part.state === "output-available")) {
        part = { type: "tool", callId: part.callId, input: {}, state: "output-available",
          name: saved.from === reply ? "document_create" : "document_edit", output: { text: saved.id } };
      }
    }
    if (part.type === "tool" && part.name.startsWith("document_")) {
      if (part.name === "document_read") return;
      // Only one draft can be edited in this question. A failed attempt has no id yet.
      const created = part.name === "document_create";
      const id = part.state === "output-available" && part.output?.text;
      if (!created && id) target = id;
      const key = created ? "new" : target;
      if (id) latest.delete(created ? "new" : "");
      latest.set(id || key, index);
    }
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
  if (!latest.size) return shown;
  const keep = new Set(latest.values());
  return shown.filter(({ part, index }) => part.type !== "tool" || !part.name.startsWith("document_") || keep.has(index));
}

/** A step in a folder of the user's computer. Every device shows it, also those without access to folders. */
export const isFolderStep = (part: MessagePart | undefined): part is ToolPart => part?.type === "tool" && part.name.startsWith("folder_");

export const isDocumentStep = (part: ToolPart) => part.name.startsWith("document_");

/** A step that an app did in a chat that was taken over from it. */
export const isOthersStep = ({ name, error }: ToolPart) => !error && !name.startsWith("folder_") && !name.startsWith("document_") && !["run_command", "write_file", "edit_file", "give_file"].includes(name);

export type WorkPart = ToolPart | PagePart;
const isWork = (part: MessagePart | undefined): part is WorkPart => part?.type === "page" || (part?.type === "tool" && part.name !== "document_read" && !isOthersStep(part));
export const isPending = (part: WorkPart) => part.type === "page" ? !part.read && !part.error : part.state === "input-available";

/** One line per kind of work between passages of the answer. Keep the first index as the line's key as steps arrive. */
export interface ReplyRow extends ShownPart { work?: readonly ShownPart[] }

function kindOf(part: MessagePart) {
  if (part.type === "page") return "page";
  if (part.type !== "tool" || isOthersStep(part)) return;
  return isDocumentStep(part) ? "document" : isFolderStep(part) ? "folder" : "computer";
}

export function replyRows(shown: readonly ShownPart[]): ReplyRow[] {
  const rows: ReplyRow[] = [];
  const groups = new Map<string, ShownPart[]>();
  let current: ShownPart[] | undefined;
  for (const item of shown) {
    const kind = kindOf(item.part);
    if (!kind && item.part.type !== "reasoning") {
      rows.push(item);
      groups.clear();
      current = undefined;
      continue;
    }
    // A leading thought keeps its line when the first step begins.
    if (kind && groups.size) current = groups.get(kind);
    if (!current) {
      current = [];
      rows.push({ ...item, work: current });
    }
    current.push(item);
    if (kind) groups.set(kind, current);
  }
  return rows;
}

export const hasFailed = (part: WorkPart) => Boolean(part.error || part.type === "tool" && (part.state === "output-error" || part.output?.killed || part.output?.exit));

/** How the work of a reply ended where it did not end well, and the place of its last step. Nothing while it goes on: the model may still get over it. */
export function workEnd({ parts, status, run }: Pick<AssistantMessage, "parts" | "status" | "run">): { index: number; how: "stopped" | "failed" | "unfinished" } | undefined {
  const index = parts.findLastIndex(isWork), last = parts[index];
  const stopped = status === "stopped" || run.state === "cancelling";
  if (!isWork(last) || (status === "streaming" && !stopped)) return undefined;
  const isOpen = isPending(last);
  // Who stops the words after it has the work.
  if (stopped && (isOpen || !parts.slice(index + 1).some((part) => part.type === "text" && part.text.trim()))) return { index, how: "stopped" };
  return hasFailed(last) ? { index, how: "failed" } : isOpen ? { index, how: "unfinished" } : undefined;
}
