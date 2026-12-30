// What a conversation looks like on disk. Raise `VERSION` with every change that
// an older app would misread, and turn the older form into the new one in `decode`.
import type { ChatSettings, Conversation } from "./types";

const VERSION = 1;

interface Stored<T> {
  version: number;
  value: T;
}

const encode = <T>(value: T) => JSON.stringify({ version: VERSION, value } satisfies Stored<T>);

/** Throws for anything this version cannot read, so nobody saves over it. */
function decode<T>(data: string): T {
  const stored: Partial<Stored<T>> | null = JSON.parse(data);
  if (stored?.version !== VERSION || !stored.value) throw new Error("This chat was saved by another version.");
  return stored.value;
}

export const encodeConversation = (conversation: Conversation) => encode(conversation);
export const encodeSettings = (settings: ChatSettings) => encode(settings);
export const decodeSettings = (data: string) => decode<ChatSettings>(data);

export function decodeConversation(data: string): Conversation {
  const conversation = decode<Conversation>(data);
  if (!Array.isArray(conversation.messages) || !conversation.chosen) throw new Error("This chat is damaged.");
  return {
    ...conversation,
    // The app closed while a reply arrived: what is there is all there will be.
    messages: conversation.messages.map((message) => message.role === "assistant" && message.status === "streaming"
      ? { ...message, status: "stopped", verification: undefined } : message),
  };
}
