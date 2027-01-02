// A conversation is a tree: editing a message or asking again adds a sibling,
// and the page shows one path through it.
import { utf8 } from "../service/bytes";
import { cleanName } from "./names";
import type { Attachment, Conversation, FilePart, GivenFile, Message, MessagePart, Source } from "./types";

const key = (parentId: string | null) => parentId ?? "";

const ordered = (siblings: Message[]) => siblings.some(({ order }) => order !== undefined)
  ? siblings.sort((a, b) => (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER)) : siblings;

/** The messages shown: from the first one down, the chosen version at each step. */
export function activePath(conversation: Conversation): Message[] {
  const children = new Map<string, Message[]>();
  for (const message of present(conversation.messages)) {
    const siblings = children.get(key(message.parentId));
    if (siblings) siblings.push(message);
    else children.set(key(message.parentId), [message]);
  }
  const path: Message[] = [];
  // Damaged data may lead back to a message already on the path.
  const seen = new Set<string>();
  let parent = "";
  for (;;) {
    const siblings = children.get(parent);
    if (conversation.chosen[parent] === "" || !siblings || seen.has(parent)) return path;
    seen.add(parent);
    const next = siblings.find(({ id }) => id === conversation.chosen[parent]) ?? ordered(siblings).at(-1)!;
    path.push(next);
    parent = next.id;
  }
}

/** All versions of a message, oldest first, itself included. */
export function versionsOf(conversation: Conversation, message: Message): Message[] {
  return ordered(present(conversation.messages).filter(({ parentId }) => parentId === message.parentId));
}

/** The version of a message that is on the page. Its own id if none is. */
export function shownVersion(conversation: Conversation | undefined, id: string): string {
  const message = conversation?.messages.find((one) => one.id === id);
  return message ? activePath(conversation!).find(({ parentId }) => parentId === message.parentId)?.id ?? id : id;
}

/** Without the deleted messages that nothing follows any more. */
function present(messages: readonly Message[]): readonly Message[] {
  if (!messages.some(({ erased }) => erased)) return messages;
  const byId = new Map(messages.map((message) => [message.id, message]));
  const needed = new Set<string>();
  for (const { id, erased } of messages) {
    if (erased) continue;
    for (let message = byId.get(id); message && !needed.has(message.id); message = byId.get(key(message.parentId))) needed.add(message.id);
  }
  return messages.filter(({ id }) => needed.has(id));
}

/** A message and all that follow it, in every version. */
export function withFollowing<T extends Pick<Message, "id" | "parentId">>(messages: readonly T[], id: string): T[] {
  const children = new Map<string, T[]>();
  for (const message of messages) {
    const siblings = children.get(key(message.parentId));
    if (siblings) siblings.push(message);
    else children.set(key(message.parentId), [message]);
  }
  const found = new Set(messages.filter((message) => message.id === id));
  // A set hands out what is added meanwhile, and nothing twice.
  for (const message of found) for (const child of children.get(message.id) ?? []) found.add(child);
  return [...found];
}

/** What is left of a deleted message: its place among the others. */
export function shellOf({ role, id, parentId, createdAt, order }: Message): Message {
  const place = { id, parentId, createdAt, ...order !== undefined && { order }, parts: [], erased: true };
  return role === "user" ? { role, ...place }
    : { role, ...place, model: "", status: "done", responses: [], run: { id: "", cursor: 0, at: 0, state: "over" } };
}

/** Whether one of these messages is among those a compaction summarises. */
export function covers(messages: readonly Pick<Message, "id" | "parentId">[], { parentId }: Pick<Message, "parentId">, ids: ReadonlySet<string>): boolean {
  const seen = new Set<string>();
  for (let at = parentId; at && !seen.has(at); at = messages.find(({ id }) => id === at)?.parentId ?? null) {
    if (ids.has(at)) return true;
    seen.add(at);
  }
  return false;
}

/** Leaves of these messages only their places, and nothing of what summarises them. The service ends any summary being written. */
export function eraseFrom(conversation: Conversation, ids: ReadonlySet<string>): Conversation {
  return {
    ...conversation,
    messages: conversation.messages.map((message) => ids.has(message.id) ? shellOf(message) : message),
    compactions: conversation.compactions?.filter((compaction) => compaction.status !== "streaming" && !covers(conversation.messages, compaction, ids)),
  };
}

/** Adds a message under its parent and shows it. */
export function append(conversation: Conversation, message: Message): Conversation {
  return choose({ ...conversation, messages: [...conversation.messages, message] }, message);
}

/** Shows this version, with the path chosen earlier below it. */
export function choose(conversation: Conversation, message: Message): Conversation {
  return { ...conversation, chosen: { ...conversation.chosen, [key(message.parentId)]: message.id } };
}

/** Chooses the versions that lead to a message. */
export function reveal(conversation: Conversation, messageId: string): Conversation {
  const byId = new Map(conversation.messages.map((message) => [message.id, message]));
  const chosen = { ...conversation.chosen };
  const seen = new Set<string>();
  for (let message = byId.get(messageId); message && !seen.has(message.id); message = byId.get(key(message.parentId))) {
    seen.add(message.id);
    chosen[key(message.parentId)] = message.id;
  }
  return { ...conversation, chosen };
}

/** The message's text, without its reasoning and attachments. */
export function textOf(message: Pick<Message, "parts">): string {
  let text = "";
  let apart = false;
  for (const part of message.parts) {
    // Text goes on after reasoning, even within a word when a reply was continued. After anything else, such as a tool, it starts anew.
    if (part.type !== "text") {
      if (part.type !== "reasoning") apart = Boolean(text);
      continue;
    }
    text += apart ? `\n\n${part.text}` : part.text;
    apart = false;
  }
  return text;
}

/** What the searches of a reply found, and the linked pages that were read. */
export const sourcesOf = (message: Message): Source[] => message.parts.flatMap((part) =>
  part.type === "search" ? part.sources ?? [] : part.type === "page" && part.read ? [{ n: part.read.n, url: part.read.url, title: part.read.title }] : []);

/** The text for reading elsewhere: with the sources that its `[n]` mean. */
export const textWithSources = (message: Message): string =>
  [textOf(message), sourcesOf(message).map(({ n, title, url }) => `- [${n}] ${title}: <${url}>`).join("\n")].filter(Boolean).join("\n\n");

/** Kinds of files whose text is never the file. */
const NOT_TEXT = /\.(?:pdf|docx?|pptx?|xlsx?|od[tps]|rtf|epub|zip|png|jpe?g|gif|webp|heic)$/i;
/** Whether the chat has an attached file itself, which then is its text. */
export const isWholeFile = ({ name, mediaType, text, size, extent }: FilePart): boolean =>
  !extent && !NOT_TEXT.test(name) && !/pdf|officedocument|msword|ms-(?:excel|powerpoint)/.test(mediaType) && utf8(text).length === size;

export function attachmentsOf(message: Message): Attachment[] {
  return message.parts.flatMap((part) => {
    if (part.type !== "image" && part.type !== "file") return [];
    const name = cleanName(part.name);
    return name === part.name ? part : { ...part, name };
  });
}

/** The files that a model gave in it. Their bytes are kept apart, and stay with the chat. */
export const filesGivenIn = ({ parts }: Message): GivenFile[] => parts.flatMap((part) => part.type === "tool" ? part.output?.file ?? [] : []);

/** A step as a copy of its chat has it: the file it gave stays with the first chat. */
export const withoutFile = (part: MessagePart): MessagePart => part.type === "tool" && part.output?.file
  ? { ...part, output: { ...part.output, file: { ...part.output.file, blob: undefined } } } : part;
