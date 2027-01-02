// What a chat looks like in its records: `StoredRecord` in services/chat/openapi.yaml.
// Raise `VERSION` with every change that an older app would misread, and turn the
// older form into the new one in `decode`. Members and parts this version does not
// know stay as they are.
import type { ChatRecord } from "./storage";
import { shellOf } from "./tree";
import type { AssistantMessage, ChatSettings, Conversation, Memory, Message, Project } from "./types";

const VERSION = 1;

interface Stored<T> {
  version: number;
  value: T;
}

export const encode = <T>(value: T) => JSON.stringify({ version: VERSION, value } satisfies Stored<T>);

/** A later version of the app saved it, in a form that this one would misread. */
export class NewerVersion extends Error {
  constructor() {
    super("This was saved by a newer version.");
  }
}

/** Throws for anything this version cannot read, so nobody saves over it. */
export function decode<T>(data: string): T {
  const stored: Partial<Stored<T>> | null = JSON.parse(data);
  if (Number(stored?.version) > VERSION) throw new NewerVersion();
  if (stored?.version !== VERSION || !stored.value) throw new Error("This was saved by another version.");
  return stored.value;
}

/** What the list needs to know of a chat, so its messages and images can stay unread. */
export type Head = Pick<Conversation, "title" | "renamed" | "pinned" | "archived" | "project" | "search" | "computer" | "thinking" | "names" | "imported" | "unread" | "createdAt" | "updatedAt" | "chosen"> & {
  /** A reply is still being written. */
  unfinished?: boolean;
};

export function headOf({ title, renamed, pinned, archived, project, search, computer, thinking, names, imported, unread, createdAt, updatedAt, chosen }: Head): Head {
  return { title, renamed, pinned, archived, project, search, computer, thinking, names, imported, unread, createdAt, updatedAt, chosen };
}

/** A project takes the place of a chat, so that it has a key of its own and goes with all its files in one step. */
export type StoredProject = Omit<Project, "id"> & { kind: "project" };

export const isProject = (stored: Entry): stored is StoredProject => "kind" in stored && stored.kind === "project";

/** The user's computer takes the place of a chat too. The service writes the files into it, and what is not named here. */
export interface StoredComputer {
  kind: "computer";
  /** Attached files, as an earlier version left them here. They are removed. */
  uploads?: readonly { blob: string }[];
  /** The last save. */
  files?: { size: number; savedAt: number };
  /** Blobs of a save that is under way or broke off. */
  pending?: readonly string[];
}

export const isComputer = (stored: Entry): stored is StoredComputer => "kind" in stored && stored.kind === "computer";

/** Private import metadata. Neither a receipt nor an unverified summary is a visible chat. */
export type ImportHead = { kind: "moves"; secret: string } | (Head & { kind: "checking" });
export const isImport = (value: Entry): value is ImportHead => "kind" in value && (value.kind === "moves" || value.kind === "checking");
type Entry = Head | StoredProject | StoredComputer | ImportHead;

/** Only a chat has no `kind`. An entry of one that this version does not know is left alone: it is nothing that the user sees or deletes here. */
export const isChat = (stored: Entry): stored is Head => !("kind" in stored);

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
  if (erased) return encode({ role, id, parentId, createdAt, order: message.order, erased });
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
  ...conversation.documents?.map((value) => ({ chat: conversation.id, id: value.id, revision: 1, data: encode(value) })) ?? [],
  { chat: conversation.id, id: conversation.id, revision: 1, data: encode(headOf(conversation)) },
];

/** The changes made here since `base`, on top of what another device wrote. */
export function mergeHead(base: Head | undefined, theirs: Head, ours: Head): Head {
  const merged = changes(base ?? theirs, theirs, ours);
  return { ...merged, thinking: ours.thinking ? changes(base?.thinking ?? {}, theirs.thinking ?? {}, ours.thinking) : theirs.thinking, names: ours.names ? { ...theirs.names, ...ours.names } : theirs.names, chosen: changes(base?.chosen ?? theirs.chosen, theirs.chosen, ours.chosen) };
}

/** What the user sets of a chat in the list, and all that is noted of it: nothing that says when it was used or is to be deleted. */
const SET = ["title", "renamed", "pinned", "archived", "project", "search", "computer", "thinking"] as const;
type SetField = typeof SET[number];
/** The fields of a head that were changed here, and when. `null` took one away. Of `thinking` it has the levels that changed. */
export type HeadNote = { [Field in SetField]?: { to: Head[Field] | null; at: number } };

export const same = (one: unknown, other: unknown) => JSON.stringify(one ?? null) === JSON.stringify(other ?? null);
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

/** `now` in place of what this tab noted `before`, of a chat or of the settings. What another tab noted stays, but for the same field the later change counts. */
export function joinNote(noted: string | undefined, before: HeadNote | SettingsNote, now: HeadNote | SettingsNote): string | undefined {
  const all = joined(noteIn(noted), before, now);
  return Object.keys(all).length ? encode(all) : undefined;
}

type Entries = { readonly [field: string]: { to?: unknown; at: number } | undefined };
/** `now` on top of what is noted, without what is only in `before`. */
function joined(noted: Entries, before: Entries, now: Entries): Entries {
  const all = { ...noted };
  for (const field of Object.keys(before)) if (!now[field] && same(all[field], before[field])) delete all[field];
  for (const [field, own] of Object.entries(now)) {
    if (!own || same(own, before[field])) continue;
    const there = all[field];
    // A memory that was deleted stays so.
    if (there && there.to === null && field.startsWith(MEMORY)) continue;
    // One from the future was noted while the clock was wrong.
    if (!there || there.at <= own.at || there.at > Date.now() || (own.to === null && field.startsWith(MEMORY))) all[field] = own;
  }
  return all;
}

const MEMORY = "memory/";
type MemoryAt = `${typeof MEMORY}${string}`;
/** A memory that was added, after another one or first, or `null` for one deleted. */
type MemoryNote = { to: Memory | null; after?: string; at: number };
/** What was changed in the settings here, and when. Of the memories it has each one that was added or deleted. */
export type SettingsNote = {
  readonly instructions?: { to: string; at: number };
  readonly remember?: { to: true | null; at: number };
  readonly links?: { to: boolean | null; at: number };
  readonly computer?: { to: false | null; at: number };
  readonly [memory: MemoryAt]: MemoryNote;
};
const memoriesIn = (note: SettingsNote) => (Object.keys(note) as (keyof SettingsNote)[]).filter((field): field is MemoryAt => field.startsWith(MEMORY));

/** The changes noted before with `change`, which was made to a list with the memories `before`. */
export function withChange(note: SettingsNote, change: Partial<ChatSettings>, before: readonly Memory[], at: number): SettingsNote {
  const { instructions, memories } = change;
  const has = (list: readonly Memory[], { id }: Memory) => list.some((one) => one.id === id);
  return joined(note, {}, {
    ...instructions !== undefined && { instructions: { to: instructions, at } },
    ..."remember" in change && { remember: { to: change.remember ?? null, at } },
    ..."links" in change && { links: { to: change.links ?? null, at } },
    ..."computer" in change && { computer: { to: change.computer ?? null, at } },
    ...memories && Object.fromEntries([
      ...before.filter((one) => !has(memories, one)).map(({ id }) => [MEMORY + id, { to: null, at }]),
      ...memories.flatMap((one, place) => has(before, one) ? [] : [[MEMORY + one.id, { to: one, after: memories[place - 1]?.id, at }]]),
    ]),
  }) as SettingsNote;
}

/** Two notes of the settings as one. */
export const bothNotes = (one: SettingsNote, other: SettingsNote) => joined(one, {}, other) as SettingsNote;

/** How long a deleted memory is known as such: longer than a device waits with something that it did not send. */
const FORGOTTEN = 365 * 24 * 60 * 60_000;

/**
 * The settings with the changes that were noted here. A deletion leaves the id of the memory, so one that
 * arrives again, or later than its deletion, does not come back. A version that does not know `forgotten`
 * keeps it as it is.
 */
export function withSettings(theirs: ChatSettings, note: SettingsNote): ChatSettings {
  const { instructions, remember, links, computer } = note;
  const noted = memoriesIn(note);
  // From now on, as the clock may have been wrong when it was deleted.
  const gone = noted.flatMap((field) => note[field]!.to ? [] : [[field.slice(MEMORY.length), Date.now()] as const]);
  const forgotten = Object.fromEntries(Object.entries({ ...Object.fromEntries(gone), ...theirs.forgotten }).filter(([, at]) => Date.now() - at < FORGOTTEN));
  const memories = [...theirs.memories ?? []];
  for (const field of noted) {
    const { to, after } = note[field]!;
    if (!to || memories.some(({ id }) => id === to.id)) continue;
    const before = memories.findIndex(({ id }) => id === after);
    memories.splice(after === undefined ? 0 : before < 0 ? memories.length : before + 1, 0, to);
  }
  return {
    ...theirs, ...instructions && { instructions: instructions.to }, ...remember && { remember: remember.to ?? undefined }, ...links && { links: links.to ?? undefined }, ...computer && { computer: computer.to ?? undefined },
    ...(theirs.memories || noted.length) && { memories: memories.filter(({ id }) => !(id in forgotten)) },
    ...(theirs.forgotten || gone.length) && { forgotten },
  };
}

export const settingsNoteIn = (noted: string | undefined): SettingsNote => noted ? decode<SettingsNote>(noted) : {};

/** `mine` with what the note has in place of what was noted `last`, for all that was not changed since. What is gone from it is stored. */
export const settingsNow = (mine: SettingsNote, last: SettingsNote, noted: SettingsNote): SettingsNote =>
  Object.fromEntries((Object.keys(mine) as (keyof SettingsNote)[]).flatMap((field) => {
    const now = same(mine[field], last[field]) ? noted[field] : mine[field];
    return now ? [[field, now]] : [];
  })) as SettingsNote;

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

export const MAX_STORED = 300_000;

export interface StoredDocument {
  role: "document";
  id: string;
  from: string;
  session: string;
  text: string;
  copy?: true;
  step?: string;
  erased?: never;
}
type Deleted = Pick<StoredDocument, "role" | "id"> & { erased: true };

export function validDocument(item: StoredDocument) {
  return item.role === "document" && typeof item.id === "string" && typeof item.from === "string"
    && typeof item.session === "string" && typeof item.text === "string" && item.text.length <= MAX_STORED
    && (item.copy === undefined || item.copy === true) && item.erased === undefined;
}

export function documentIn({ id, data }: ChatRecord) {
  const item = decode<StoredDocument | Deleted>(data);
  if (item.role !== "document") return undefined;
  if (item.id !== id || (!item.erased && !validDocument(item))) throw new Error("This document is damaged.");
  return item;
}
