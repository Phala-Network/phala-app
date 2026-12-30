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
  // Damaged data may lead back to a message already on the path.
  const seen = new Set<string>();
  let parent = "";
  for (;;) {
    const siblings = children.get(parent);
    if (!siblings || seen.has(parent)) return path;
    seen.add(parent);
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
export function textOf(message: Message): string {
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

export function attachmentsOf(message: Message): Attachment[] {
  return message.parts.filter((part): part is Attachment => part.type === "image" || part.type === "file");
}
