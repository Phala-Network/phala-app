// What a chat looks like in its records. Raise `VERSION` with every change that
// an older app would misread, and turn the older form into the new one in `decode`.
import type { ChatRecord } from "./storage";
import type { Conversation, Message } from "./types";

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
export type Head = Pick<Conversation, "title" | "renamed" | "pinned" | "unread" | "createdAt" | "updatedAt" | "chosen"> & {
  /** A reply is still being written. */
  unfinished?: boolean;
};

export function headOf({ title, renamed, pinned, unread, createdAt, updatedAt, chosen }: Head): Head {
  return { title, renamed, pinned, unread, createdAt, updatedAt, chosen };
}

/** Images have entries of their own: the message only names them. */
export const encodeMessage = (message: Message) => encode({
  ...message, parts: message.parts.map((part) => part.type === "image" ? { ...part, dataUrl: "" } : part),
});

/** A chat without images, as records written once. */
export const recordsOf = (conversation: Conversation): ChatRecord[] => [
  ...conversation.messages.map((message) => ({ chat: conversation.id, id: message.id, revision: 1, data: encodeMessage(message) })),
  { chat: conversation.id, id: conversation.id, revision: 1, data: encode(headOf(conversation)) },
];

/** The changes made here since `base`, on top of what another device wrote. */
export function mergeHead(base: Head | undefined, theirs: Head, ours: Head): Head {
  return { ...changes(base ?? theirs, theirs, ours), chosen: changes(base?.chosen ?? theirs.chosen, theirs.chosen, ours.chosen) };
}

function changes<T extends object>(base: T, theirs: T, ours: T): T {
  const merged = { ...theirs };
  for (const key in ours) if (ours[key] !== base[key]) merged[key] = ours[key];
  return merged;
}

/** Only a reply changes after it was sent: the later run wins, then whoever read more of it. */
export function mergeMessage(theirs: Message, ours: Message): Message {
  if (theirs.role !== "assistant" || ours.role !== "assistant") return theirs;
  // Run ids are UUIDv7, so they sort by the time they were made.
  if (ours.run.id !== theirs.run.id) return ours.run.id > theirs.run.id ? ours : theirs;
  const order = { open: 0, cancelling: 1, over: 2 };
  const ahead = order[ours.run.state] - order[theirs.run.state] || ours.run.cursor - theirs.run.cursor;
  return ahead > 0 ? ours : theirs;
}
