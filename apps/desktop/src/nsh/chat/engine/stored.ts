// What a chat looks like in its records: `StoredRecord` in services/chat/openapi.yaml.
// Raise `VERSION` with every change that an older app would misread, and turn the
// older form into the new one in `decode`. Members and parts this version does not
// know stay as they are.
import type { ChatRecord } from "./storage";
import { shellOf } from "./tree";
import type { AssistantMessage, Conversation, Message, Project } from "./types";

const VERSION = 1;

interface Stored<T> {
  version: number;
  value: T;
}

export const encode = <T>(value: T) => JSON.stringify({ version: VERSION, value } satisfies Stored<T>);

/** Throws for anything this version cannot read, so nobody saves over it. */
export function decode<T>(data: string): T {
  const stored: Partial<Stored<T>> | null = JSON.parse(data);
  if (stored?.version !== VERSION || !stored.value) throw new Error("This was saved by another version.");
  return stored.value;
}

/** What the list needs to know of a chat, so its messages and images can stay unread. */
export type Head = Pick<Conversation, "title" | "renamed" | "pinned" | "archived" | "project" | "search" | "thinking" | "names" | "imported" | "unread" | "createdAt" | "updatedAt" | "chosen"> & {
  /** A reply is still being written. */
  unfinished?: boolean;
};

export function headOf({ title, renamed, pinned, archived, project, search, thinking, names, imported, unread, createdAt, updatedAt, chosen }: Head): Head {
  return { title, renamed, pinned, archived, project, search, thinking, names, imported, unread, createdAt, updatedAt, chosen };
}

/** A project takes the place of a chat, so that it has a key of its own and goes with all its files in one step. */
export type StoredProject = Omit<Project, "id"> & { kind: "project" };

export const isProject = (stored: Head | StoredProject): stored is StoredProject => "kind" in stored && stored.kind === "project";

/** Only a chat has no `kind`. An entry of one that this version does not know is left alone: it is nothing that the user sees or deletes here. */
export const isChat = (stored: Head | StoredProject): stored is Head => !("kind" in stored);

/** The changes made here since `base`, on top of what another device wrote: its files too, one by one. */
export function mergeProject(base: StoredProject, theirs: StoredProject, ours: StoredProject): StoredProject {
  return { ...changes(base, theirs, ours), files: mergeItems(base.files, theirs.files, ours.files) };
}

/** The same for a list of things that are only added and removed. */
export function mergeItems<T extends { id: string }>(base: readonly T[], theirs: readonly T[], ours: readonly T[]): T[] {
  const has = (list: readonly T[], id: string) => list.some((item) => item.id === id);
  return [...theirs.filter(({ id }) => has(ours, id) || !has(base, id)), ...ours.filter(({ id }) => !has(base, id) && !has(theirs, id))];
}

export function decodeMessage(data: string): Message {
  const message = decode<Message | (Omit<AssistantMessage, "role"> & { role: "compaction" })>(data);
  if (message.role === "compaction") return { ...message, role: "assistant", compaction: true };
  return message.erased ? shellOf(message) : message;
}

/** Images have entries of their own: the message only names them. */
export function encodeMessage(message: Message): string {
  const { role, id, parentId, createdAt, erased } = message;
  if (erased) return encode({ role, id, parentId, createdAt, erased });
  const parts = message.parts.map((part) => part.type === "image" ? { ...part, dataUrl: "" } : part);
  if (message.role === "user") return encode({ ...message, parts });
  const { status, error, verification, compaction, ...reply } = message;
  return encode({
    ...reply, status, parts, role: compaction ? "compaction" : role,
    // A refused Continue says so only here.
    error: status === "error" ? error : undefined,
    // A check without a result is made again by whoever reads the reply.
    verification: verification?.state === "verified" || verification?.state === "failed" ? verification : undefined,
  });
}

/** A chat as records written once. Its images are kept apart. */
export const recordsOf = (conversation: Conversation): ChatRecord[] => [
  ...conversation.messages.map((message) => ({ chat: conversation.id, id: message.id, revision: 1, data: encodeMessage(message) })),
  { chat: conversation.id, id: conversation.id, revision: 1, data: encode(headOf(conversation)) },
];

/** The changes made here since `base`, on top of what another device wrote. */
export function mergeHead(base: Head | undefined, theirs: Head, ours: Head): Head {
  return { ...changes(base ?? theirs, theirs, ours), thinking: ours.thinking ? changes(base?.thinking ?? {}, theirs.thinking ?? {}, ours.thinking) : theirs.thinking, names: ours.names ? { ...theirs.names, ...ours.names } : theirs.names, chosen: changes(base?.chosen ?? theirs.chosen, theirs.chosen, ours.chosen) };
}

/** What the user sets of a chat in the list, and all that is noted of it: nothing that says when it was used or is to be deleted. */
const SET = ["title", "renamed", "pinned", "archived", "project", "search", "thinking"] as const;
type SetField = typeof SET[number];
/** The fields of a head that were changed here, and when. `null` took one away. Of `thinking` it has the levels that changed. */
export type HeadNote = { [Field in SetField]?: { to: Head[Field] | null; at: number } };

const same = (one: unknown, other: unknown) => JSON.stringify(one ?? null) === JSON.stringify(other ?? null);
const fieldsIn = (note: HeadNote) => SET.filter((field) => note[field]);
/** Throws for the note of a newer version, so nobody notes over it. */
const noteIn = (noted: string | undefined): HeadNote => noted ? decode<HeadNote>(noted) : {};

/** What differs from `base`. What was noted `before` keeps its time, and all else was changed `at` this one. */
export function changedIn(base: Head, ours: Head, before: HeadNote, at: number): HeadNote {
  return Object.fromEntries(SET.filter((field) => !same(base[field], ours[field])).map((field) => {
    const to = field === "thinking" && ours.thinking
      ? Object.fromEntries(Object.entries(ours.thinking).filter(([model, level]) => base.thinking?.[model] !== level)) : ours[field] ?? null;
    return [field, same(before[field]?.to, to) && before[field] || { to, at }];
  }));
}

/** `now` in place of what this tab noted `before`. What another tab noted stays, but for the same field the later change counts. */
export function joinNote(noted: string | undefined, before: HeadNote, now: HeadNote): string | undefined {
  const all: Record<string, { at: number }> = { ...noteIn(noted) };
  for (const field of fieldsIn(before)) if (!now[field] && same(all[field], before[field])) delete all[field];
  for (const field of fieldsIn(now)) {
    if (same(now[field], before[field])) continue;
    const there = all[field]?.at ?? 0;
    // One from the future was noted while the clock was wrong.
    if (there <= now[field]!.at || there > Date.now()) all[field] = now[field]!;
  }
  return Object.keys(all).length ? encode(all) : undefined;
}

/** What is stored, with the changes that were noted here. */
export function withNote(theirs: Head, noted: string | undefined): { head: Head; note: HeadNote } {
  const note = noteIn(noted);
  const set = Object.fromEntries(fieldsIn(note).map((field) => [field, note[field]!.to ?? undefined]));
  return { note, head: { ...theirs, ...set, ...note.thinking && { thinking: { ...theirs.thinking, ...note.thinking.to } } } };
}

/**
 * For the fields that this tab noted as `mine` and that are not so in the note any more: another tab
 * changed them later, or they are stored. Tells what they are now, for those that `ours` still has as
 * noted, and what the note has of the fields of `mine`.
 */
export function givenWay(mine: HeadNote, noted: string | undefined, theirs: Head, ours: Head): { set: Partial<Head>; note: HeadNote } | undefined {
  const { head, note } = withNote(theirs, noted);
  const lost = fieldsIn(mine).filter((field) => !same(note[field], mine[field]));
  if (!lost.length) return undefined;
  const still = lost.filter((field) => field === "thinking"
    ? Object.entries(mine.thinking?.to ?? {}).every(([model, level]) => ours.thinking?.[model] === level) : same(ours[field], mine[field]!.to));
  return {
    set: Object.fromEntries(still.map((field) => [field, head[field]])),
    note: Object.fromEntries(fieldsIn(mine).filter((field) => note[field]).map((field) => [field, note[field]])),
  };
}

function changes<T extends object>(base: T, theirs: T, ours: T): T {
  const merged = { ...theirs };
  for (const key in ours) if (ours[key] !== base[key]) merged[key] = ours[key];
  return merged;
}

/** What is stored counts. This device only adds what it found out about the same run: how it ended, and its verification. */
export function mergeMessage(theirs: Message, ours: Message): Message {
  if (theirs.role !== "assistant" || ours.role !== "assistant" || theirs.run.id !== ours.run.id) return theirs;
  if (theirs.run.state !== "over") return ours.run.state === "over" ? ours : theirs;
  return ours.verification && !theirs.verification ? { ...theirs, verification: ours.verification } : theirs;
}
