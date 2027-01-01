// Finding, grouping and exporting conversations. All of it runs on this device.
import { activePath, attachmentsOf, textOf, textWithSources } from "./tree";
import type { ChatSettings, Conversation, Message, WholeProject } from "./types";

/** The list as other chat apps have it: the pinned chats, and all others, each with the last used first. */
export function groupConversations(conversations: readonly Conversation[]) {
  const sorted = [...conversations].sort((a, b) => b.updatedAt - a.updatedAt);
  return { pinned: sorted.filter(({ pinned }) => pinned), recent: sorted.filter(({ pinned }) => !pinned) };
}

export interface SearchResult {
  conversation: Conversation;
  /** The text around the match, when a message matched and not only the title. */
  snippet?: string;
  /** The message that matched. */
  messageId?: string;
}

const LEAD = 30;

/** Every word of the query must appear, in the title or in one message. Chats with it in the title come first, and among each the newest; in a chat, a match on the path shown goes before other versions. */
export function searchConversations(conversations: readonly Conversation[], query: string): SearchResult[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const matches = (text: string) => {
    const lower = text.toLowerCase();
    return words.every((word) => lower.includes(word));
  };
  const titled = new Set(conversations.filter(({ title }) => matches(title)));
  return [...conversations].sort((a, b) => Number(titled.has(b)) - Number(titled.has(a)) || b.updatedAt - a.updatedAt).flatMap((conversation): SearchResult[] => {
    for (const message of [...activePath(conversation), ...conversation.messages]) {
      const text = textOf(message);
      if (matches(text)) return [{ conversation, snippet: snippet(message, words[0]!), messageId: message.id }];
    }
    return titled.has(conversation) ? [{ conversation }] : [];
  });
}

/** Each message on one line, made once and not at every key: a message that changes is another object. */
const lines = new WeakMap<Message, string>();

function snippet(message: Message, word: string): string {
  // Table rules and Markdown marks only get in the way of the few words shown.
  const line = lines.get(message) ?? textOf(message).replace(/[|*#`]+|-{3,}:?/g, " ").replace(/\s+/g, " ").trim();
  lines.set(message, line);
  const at = Math.max(0, line.toLowerCase().indexOf(word) - LEAD);
  return `${at ? "…" : ""}${line.slice(at, at + 160)}`;
}

interface ExportWords {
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

/** Every saved conversation with all its versions, for a backup, another account or another app. `readExport` reads it. `partial`: the ids of those that are not whole, which the file says. */
export function toJson(conversations: readonly Conversation[], projects: readonly WholeProject[], { instructions, memories }: ChatSettings, now: number, partial?: ReadonlySet<string>): string {
  return `${JSON.stringify({
    version: 1,
    exportedAt: new Date(now).toISOString(),
    settings: { instructions, memories },
    projects: projects.map(({ imported, ...project }) => project),
    conversations: conversations.filter(({ temporary, messages }) => !temporary && messages.length).map((chat) => partial?.has(chat.id) ? { ...chat, partial: true, imported: chat.imported?.from === "RedPill" ? undefined : chat.imported } : chat),
  }, null, 2)}\n`;
}

/** A file name every desktop system accepts. */
export function fileName(title: string, extension: string): string {
  const name = [...title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim()].slice(0, 60).join("");
  return `${name.replace(/[. ]+$/, "") || "Chat"}.${extension}`;
}
