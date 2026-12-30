// Finding, grouping and exporting conversations. All of it runs on this device.
import { activePath, attachmentsOf, textOf, textWithSources } from "./tree";
import type { ChatModel, Conversation, Message } from "./types";

export interface ConversationGroup {
  id: "pinned" | "today" | "yesterday" | "week" | "older";
  conversations: Conversation[];
}

const DAY = 24 * 60 * 60 * 1000;

/** The list as mainstream chat apps group it: pinned first, then by the day of the last message. */
export function groupConversations(conversations: readonly Conversation[], now: number): ConversationGroup[] {
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  // Noon of the day before is safe from daylight saving changes.
  const yesterday = new Date(midnight - DAY / 2).setHours(0, 0, 0, 0);
  const week = new Date(midnight - 6.5 * DAY).setHours(0, 0, 0, 0);
  const groups: ConversationGroup[] = (["pinned", "today", "yesterday", "week", "older"] as const)
    .map((id) => ({ id, conversations: [] }));
  for (const conversation of [...conversations].sort((a, b) => b.updatedAt - a.updatedAt)) {
    const at = conversation.updatedAt;
    const group = conversation.pinned ? 0 : at >= midnight ? 1 : at >= yesterday ? 2 : at >= week ? 3 : 4;
    groups[group]!.conversations.push(conversation);
  }
  return groups.filter(({ conversations: { length } }) => length);
}

export interface SearchResult {
  conversation: Conversation;
  /** The text around the match, when a message matched and not only the title. */
  snippet?: string;
  /** The message that matched. */
  messageId?: string;
}

const LEAD = 30;

/** Every word of the query must appear, in the title or in one message. Newest first; in a chat, a match on the path shown goes before other versions. */
export function searchConversations(conversations: readonly Conversation[], query: string): SearchResult[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const matches = (text: string) => {
    const lower = text.toLowerCase();
    return words.every((word) => lower.includes(word));
  };
  return [...conversations].sort((a, b) => b.updatedAt - a.updatedAt).flatMap((conversation): SearchResult[] => {
    for (const message of [...activePath(conversation), ...conversation.messages]) {
      const text = textOf(message);
      if (matches(text)) return [{ conversation, snippet: snippet(text, words[0]!), messageId: message.id }];
    }
    return matches(conversation.title) ? [{ conversation }] : [];
  });
}

function snippet(text: string, word: string): string {
  // Table rules and Markdown marks only get in the way of the few words shown.
  const line = text.replace(/[|*#`]+|-{3,}:?/g, " ").replace(/\s+/g, " ").trim();
  const at = Math.max(0, line.toLowerCase().indexOf(word) - LEAD);
  return `${at ? "…" : ""}${line.slice(at, at + 160)}`;
}

/** Kept free for the next message and its reply, as OpenCode does before it shortens a session. */
const RESERVE_SHARE = 0.15;
const RESERVE = 16_000;

/**
 * Whether the next message may not fit. It goes by what the model counted for
 * the last reply: without that count, or without a limit in the catalog, there
 * is nothing to say.
 */
export function nearlyFull(path: readonly Message[], model: ChatModel | undefined): boolean {
  const usage = path.flatMap((message) => message.role === "assistant" ? message.responses.at(-1)?.usage ?? [] : []).at(-1);
  if (!usage || !model?.contextLength) return false;
  const reserve = Math.max(model.contextLength * RESERVE_SHARE, Math.min(model.maxOutput ?? RESERVE, RESERVE));
  return usage.inputTokens + usage.outputTokens > model.contextLength - reserve;
}

export interface ExportWords {
  modelName: (id: string) => string;
  /** The heading of the user's messages. */
  you: string;
  attached: (name: string) => string;
}

/** One conversation as it is shown, for reading elsewhere. */
export function toMarkdown(conversation: Conversation, { modelName, you, attached }: ExportWords): string {
  const sections = activePath(conversation).filter(({ erased }) => !erased).map((message) => {
    const files = attachmentsOf(message).map(({ name }) => `> ${attached(name)}`).join("\n");
    const heading = message.role === "user" ? you : modelName(message.model);
    return [`## ${heading}`, files, textWithSources(message)].filter(Boolean).join("\n\n");
  });
  return `${[`# ${conversation.title}`, ...sections].join("\n\n")}\n`;
}

/** Every saved conversation with all its versions, for a backup or another app. */
export function toJson(conversations: readonly Conversation[], now: number): string {
  return `${JSON.stringify({
    version: 1,
    exportedAt: new Date(now).toISOString(),
    conversations: conversations.filter(({ temporary, messages }) => !temporary && messages.length),
  }, null, 2)}\n`;
}

/** A file name every desktop system accepts. */
export function fileName(title: string, extension: string): string {
  const name = [...title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim()].slice(0, 60).join("");
  return `${name.replace(/[. ]+$/, "") || "Chat"}.${extension}`;
}
