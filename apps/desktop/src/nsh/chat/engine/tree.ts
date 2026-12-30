// A conversation is a tree: editing a message or asking again adds a sibling,
// and the page shows one path through it.
import type { Attachment, Conversation, Message } from "./types";

const key = (parentId: string | null) => parentId ?? "";

/** The messages shown: from the first one down, the chosen version at each step. */
export function activePath(conversation: Conversation): Message[] {
  const children = new Map<string, Message[]>();
  for (const message of conversation.messages) {
    const siblings = children.get(key(message.parentId));
    if (siblings) siblings.push(message);
    else children.set(key(message.parentId), [message]);
  }
  const path: Message[] = [];
  let parent = "";
  for (;;) {
    const siblings = children.get(parent);
    if (!siblings) return path;
    const next = siblings.find(({ id }) => id === conversation.chosen[parent]) ?? siblings.at(-1)!;
    path.push(next);
    parent = next.id;
  }
}

/** All versions of a message, oldest first, itself included. */
export function versionsOf(conversation: Conversation, message: Message): Message[] {
  return conversation.messages.filter(({ parentId }) => parentId === message.parentId);
}

/** Adds a message under its parent and shows it. */
export function append(conversation: Conversation, message: Message): Conversation {
  return choose({ ...conversation, messages: [...conversation.messages, message] }, message);
}

/** Shows this version, with the path chosen earlier below it. */
export function choose(conversation: Conversation, message: Message): Conversation {
  return { ...conversation, chosen: { ...conversation.chosen, [key(message.parentId)]: message.id } };
}

/** The message's text, without its reasoning and attachments. */
export function textOf(message: Message): string {
  let text = "";
  for (const part of message.parts) if (part.type === "text") text += part.text;
  return text;
}

export function attachmentsOf(message: Message): Attachment[] {
  return message.parts.filter((part): part is Attachment => part.type === "image" || part.type === "file");
}
