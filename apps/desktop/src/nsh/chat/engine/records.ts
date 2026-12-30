// Saves chats as records: only what changed, in order, and never over what
// another tab or device wrote meanwhile.
import { type ChatRecord, type ChatStorage, RevisionConflict } from "./storage";
import { decode, encode, encodeMessage, type Head, headOf, mergeHead, mergeMessage } from "./stored";
import type { ChatSettings, Conversation, Message } from "./types";

/** Stands for the account itself, whose one record is its settings. */
const SETTINGS = "settings";

export interface RecordsOptions {
  storage: ChatStorage;
  find: (id: string) => Conversation | undefined;
  /** Takes over what another tab or device wrote. */
  update: (id: string, change: (conversation: Conversation) => Conversation) => void;
  onUnsaved: (unsaved: boolean) => void;
}

export function createRecords({ storage, find, update, onUnsaved }: RecordsOptions) {
  const revisions = new Map<string, number>();
  /** What the last known revision holds. */
  const messages = new Map<string, Message>();
  const heads = new Map<string, Head>();
  const images = new Set<string>();
  const place = (chat: string, id: string) => `${chat}/${id}`;
  const known = ({ chat, id, revision }: ChatRecord) => revisions.set(place(chat, id), revision);

  // One write after another, so an older state never lands on a newer one.
  let writes = Promise.resolve();
  const unsaved = new Set<string>();
  const enqueue = (id: string, task: () => Promise<void>) => {
    writes = writes.then(task).then(() => unsaved.delete(id), () => unsaved.add(id)).then(() => onUnsaved(unsaved.size > 0));
  };

  /** Writes the next revision, merged with the stored one when that is news. Returns what is stored then. */
  const put = async <T>(chat: string, id: string, value: T, form: (value: T) => string, merge: (theirs: T, ours: T) => T): Promise<T> => {
    for (;;) {
      const record = { chat, id, revision: (revisions.get(place(chat, id)) ?? 0) + 1, data: form(value) };
      try {
        await storage.write(record);
        known(record);
        return value;
      } catch (error) {
        if (!(error instanceof RevisionConflict)) throw error;
        const theirs = decode<T>(error.current.data);
        known(error.current);
        value = merge(theirs, value);
        if (value === theirs) return value;
      }
    }
  };

  const writeMessage = async (chat: string, message: Message) => {
    for (const part of message.parts) {
      if (part.type !== "image" || images.has(part.id)) continue;
      await storage.writeBlob(chat, part.id, part.dataUrl);
      images.add(part.id);
    }
    const stored = await put(chat, message.id, message, encodeMessage, mergeMessage);
    messages.set(message.id, stored);
    if (stored !== message) {
      update(chat, (conversation) => ({
        ...conversation, messages: conversation.messages.map((ours) => ours.id === stored.id ? mergeMessage(stored, ours) : ours),
      }));
    }
  };

  /** Messages first, so a chat in the list always has them. */
  const writeChat = async (id: string) => {
    const conversation = find(id);
    if (!conversation) return;
    for (const message of conversation.messages) if (messages.get(message.id) !== message) await writeMessage(id, message);
    const base = heads.get(id);
    const head: Head = {
      ...headOf(conversation),
      unfinished: conversation.body ? base?.unfinished
        : conversation.messages.some((message) => message.role === "assistant" && message.run.state !== "over") || undefined,
    };
    if (JSON.stringify(head) === JSON.stringify(base)) return;
    const stored = await put(id, id, head, encode, (theirs, ours) => mergeHead(base, theirs, ours));
    heads.set(id, stored);
    if (stored !== head) update(id, (current) => ({ ...current, ...headOf(mergeHead(head, stored, headOf(current))) }));
  };

  return {
    /** The list and the settings. No message is read. */
    async load() {
      const conversations: Conversation[] = [];
      const unfinished: string[] = [];
      let settings: ChatSettings | undefined;
      let unreadable = 0;
      for (const record of await storage.heads()) {
        try {
          known(record);
          if (record.chat === SETTINGS) {
            settings = decode<ChatSettings>(record.data);
            continue;
          }
          const head = decode<Head>(record.data);
          heads.set(record.chat, head);
          conversations.push({ id: record.chat, ...headOf(head), messages: [], body: "absent" });
          if (head.unfinished) unfinished.push(record.chat);
        } catch {
          unreadable += 1;
        }
      }
      return { conversations, unfinished, settings, unreadable };
    },

    /** One chat's messages with their images, oldest first. */
    async messages(chat: string): Promise<Message[]> {
      const found = await Promise.all((await storage.records(chat)).filter(({ id }) => id !== chat).map(async (record) => {
        const message = decode<Message>(record.data);
        const parts = await Promise.all(message.parts.map(async (part) => {
          if (part.type !== "image") return part;
          const dataUrl = await storage.readBlob(chat, part.id);
          if (!dataUrl) throw new Error("An image of this chat is missing.");
          images.add(part.id);
          return { ...part, dataUrl };
        }));
        const whole = { ...message, parts };
        known(record);
        messages.set(message.id, whole);
        return whole;
      }));
      return found.sort((a, b) => a.createdAt - b.createdAt);
    },

    /** The only way a chat reaches storage: a temporary or empty one never does. */
    save(id: string) {
      const conversation = find(id);
      if (conversation && !conversation.temporary && (conversation.body || conversation.messages.length)) enqueue(id, () => writeChat(id));
    },

    saveSettings: (settings: ChatSettings) =>
      enqueue(SETTINGS, async () => void await put(SETTINGS, SETTINGS, settings, encode, (_theirs, ours) => ours)),

    remove: (id: string) => enqueue(id, () => storage.remove(id)),

    /** Removes every chat, those this version cannot read included. */
    removeAll: () => enqueue("all", async () => {
      for (const { chat } of await storage.heads()) if (chat !== SETTINGS) await storage.remove(chat);
      unsaved.clear();
    }),

    /** Resolves when everything changed so far is saved. */
    saved: () => writes,
  };
}
