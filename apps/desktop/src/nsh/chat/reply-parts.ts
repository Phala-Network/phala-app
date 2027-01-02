// What of a reply's parts has a place on the page.
import type { Message, MessagePart, ToolPart } from "./engine/types";

interface Move { from: string; to: string }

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

const isUnverified = ({ output }: ToolPart) => Boolean(output?.text?.startsWith("Could not verify"));

/** Whether a reply changed or moved a file there, or may have. */
export const changedFiles = ({ parts }: Message) => parts.some((part) => isFolderStep(part) && (part.name === "folder_edit" || part.name === "folder_move") && (!part.error || isUnverified(part)));
export const movedFiles = (message: Message) => message.parts.some((part) => isFolderStep(part) && part.name === "folder_move") && changedFiles(message);

/** The plan of a step that moves files. Nothing where it is not one. */
export function movesOf({ name, input }: ToolPart): readonly Move[] {
  const moves = name === "folder_move" && Array.isArray(input.moves) ? input.moves : [];
  return moves.every((one): one is Move => typeof one?.from === "string" && typeof one.to === "string") ? moves : [];
}

/** What came of each pair of a plan. The words for the model are fixed English, and number the pairs from 1. `unsure`: it may have either name. */
export function movedOf(part: ToolPart): { moved: readonly Move[]; unsure: readonly Move[]; refused: readonly Move[]; /** Of `refused`, the one that stopped the plan. */ cause?: Move } {
  const all = movesOf(part), text = part.output?.text ?? "";
  if (part.state === "output-available" && !part.error) return { moved: all, unsure: [], refused: [] };
  if (part.state === "input-available") return { moved: [], unsure: all, refused: [] };
  if (!isUnverified(part)) return { moved: [], unsure: [], refused: all, cause: all[Number(/^Cannot move pair (\d+)\./.exec(text)?.[1]) - 1] };
  const verified = new Set(/\(numbered from 1\): \[([\d, ]*)\]/.exec(text)?.[1]?.split(",").map(Number));
  return { moved: all.filter((_, index) => verified.has(index + 1)), unsure: all.filter((_, index) => !verified.has(index + 1)), refused: [] };
}

/** What came of several plans, counted in files: one that was moved on, or moved after a refusal, is one file. `refused`: the plans with files that stayed. `missed`: the number of those refused whose files another plan reached. */
export function movedIn(plans: readonly ToolPart[]) {
  const of = (part: ToolPart, which: "moved" | "unsure" | "refused") => movedOf(part)[which].map(({ from, to }) => ({ from: `${part.input.folder} ${from}`, to: `${part.input.folder} ${to}` }));
  const moved = plans.flatMap((part) => of(part, "moved")), unsure = plans.flatMap((part) => of(part, "unsure"));
  const reached = new Set([...moved, ...unsure].map(({ from }) => from));
  const stays = (part: ToolPart) => of(part, "refused").map(({ from }) => from).filter((from) => !reached.has(from));
  const refused = plans.filter((part) => stays(part).length);
  return {
    moved: moved.filter(({ from }, index) => !moved.slice(0, index).some(({ to }) => to === from)).length,
    unsure: unsure.length, stays: new Set(refused.flatMap(stays)).size, refused,
    missed: plans.filter((part) => of(part, "refused").length && !stays(part).length).length,
  };
}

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
