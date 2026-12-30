// Saves chats as records: only what changed, in order, and never over what
// another tab or device wrote meanwhile.
import { type ChatRecord, type ChatStorage, RevisionConflict } from "./storage";
import { decode, encode, encodeMessage, type Head, headOf, mergeHead, mergeMessage } from "./stored";
import { ChatError, type ChatSettings, type Conversation, type Message, type TurnStore } from "./types";

export interface RecordsOptions {
  storage: ChatStorage;
  /** The account's id. It is also the place of the settings. */
  account: string;
  find: (id: string) => Conversation | undefined;
  /** Takes over what another tab or device wrote. */
  update: (id: string, change: (conversation: Conversation) => Conversation) => void;
  onUnsaved: (unsaved: boolean) => void;
  /** Called once a message of the user is stored. */
  onStored?: (messageId: string) => void;
}

export function createRecords({ storage, account, find, update, onUnsaved, onStored }: RecordsOptions) {
  const revisions = new Map<string, number>();
  /** What the last known revision holds. */
  const messages = new Map<string, Message>();
  const heads = new Map<string, Head>();
  const images = new Set<string>();
  const place = (chat: string, id: string) => `${chat}/${id}`;
  const noteStored = (message: Message) => {
    const first = !messages.has(message.id);
    messages.set(message.id, message);
    if (first && message.role === "user") onStored?.(message.id);
  };
  const known = ({ chat, id, revision }: ChatRecord) => revisions.set(place(chat, id), revision);

  // One write after another, so an older state never lands on a newer one.
  let writes = Promise.resolve();
  const unsaved = new Set<string>();
  const enqueue = (id: string, task: () => Promise<void>) => {
    writes = writes.then(task).then(() => unsaved.delete(id), () => unsaved.add(id)).then(() => onUnsaved(unsaved.size > 0));
  };

  /** Another device put the chat into the bin. What was not saved is, once it is restored. */
  const noteBinned = async (id: string, error: unknown) => {
    if (!(error instanceof ChatError && error.kind === "binned")) throw error;
    const binnedUntil = (await storage.heads()).find(({ chat }) => chat === id)?.binnedUntil;
    update(id, (conversation) => ({ ...conversation, binnedUntil }));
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

  /** What is not stored yet. A reply is the service's to write until its run is over. */
  const changed = ({ messages: all }: Conversation) => all.filter((message) => {
    const stored = messages.get(message.id);
    return message !== stored && (message.role === "user" || message.run.state === "over")
      && !(stored && encodeMessage(stored) === encodeMessage(message));
  });

  const writeImages = async (chat: string, { parts }: Message) => {
    for (const part of parts) {
      if (part.type !== "image" || images.has(part.id)) continue;
      await storage.writeBlob(chat, part.id, part.dataUrl);
      images.add(part.id);
    }
  };

  const writeMessage = async (chat: string, message: Message) => {
    await writeImages(chat, message);
    let stored: Message;
    try {
      stored = await put(chat, message.id, message, encodeMessage, mergeMessage);
    } catch (error) {
      // Another device lets the reply go on, which makes this change out of date.
      if (error instanceof ChatError && error.kind === "busy") return;
      throw error;
    }
    noteStored(stored);
    if (stored !== message) {
      update(chat, (conversation) => ({
        ...conversation, messages: conversation.messages.map((ours) =>
          ours.id !== stored.id || (ours.role === "assistant" && ours.run.state !== "over") ? ours : mergeMessage(stored, ours)),
      }));
    }
  };

  /** The chat's summary, when it differs from the stored one. */
  const nextHead = (conversation: Conversation): Head | undefined => {
    const base = heads.get(conversation.id);
    const head: Head = {
      ...base, ...headOf(conversation),
      unfinished: conversation.body ? base?.unfinished
        : conversation.messages.some((message) => message.role === "assistant" && message.run.state !== "over") || undefined,
    };
    return JSON.stringify(head) === JSON.stringify(base) ? undefined : head;
  };

  /** Messages first, so a chat in the list always has them. */
  const writeChat = async (id: string) => {
    const conversation = find(id);
    if (!conversation) return;
    for (const message of changed(conversation)) await writeMessage(id, message);
    const base = heads.get(id);
    const head = nextHead(conversation);
    if (!head) return;
    const stored = await put(id, id, head, encode, (theirs, ours) => mergeHead(base, theirs, ours));
    heads.set(id, stored);
    if (stored !== head) update(id, (current) => ({ ...current, ...headOf(mergeHead(head, stored, headOf(current))) }));
  };

  /** A message as it is stored, with its images. */
  const open = async (record: ChatRecord): Promise<Message> => {
    const message = decode<Message>(record.data);
    const parts = await Promise.all(message.parts.map(async (part) => {
      if (part.type !== "image") return part;
      const dataUrl = await storage.readBlob(record.chat, part.id);
      if (!dataUrl) throw new Error("An image of this chat is missing.");
      images.add(part.id);
      return { ...part, dataUrl };
    }));
    const whole = { ...message, parts };
    known(record);
    messages.set(message.id, whole);
    return whole;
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
          if (record.chat === account) {
            settings = decode<ChatSettings>(record.data);
            continue;
          }
          const head = decode<Head>(record.data);
          heads.set(record.chat, head);
          conversations.push({ id: record.chat, ...headOf(head), binnedUntil: record.binnedUntil, messages: [], body: "absent" });
          if (head.unfinished) unfinished.push(record.chat);
        } catch {
          if (!record.binnedUntil) unreadable += 1;
        }
      }
      return { conversations, unfinished, settings, unreadable };
    },

    /** One chat's messages with their images, oldest first. */
    async messages(chat: string): Promise<Message[]> {
      const found = await Promise.all((await storage.records(chat)).filter(({ id }) => id !== chat).map(open));
      return found.sort((a, b) => a.createdAt - b.createdAt);
    },

    /** One message as it is stored now. */
    async message(chat: string, id: string): Promise<Message | undefined> {
      const record = await storage.record(chat, id);
      return record && open(record);
    },

    /**
     * Starts the run of a reply, which stores the chat's unsaved records in the
     * same step. `send` tells whether it did. What it did not store is saved on its own.
     */
    start<T extends { created: boolean }>(id: string, replyId: string, send: (store: TurnStore) => Promise<T>): Promise<T> {
      const started = writes.then(async () => {
        const conversation = find(id);
        const reply = conversation?.messages.find((message) => message.id === replyId);
        if (!conversation || !reply?.parentId) throw new ChatError("interrupted", "The chat was deleted.");
        const unsent = changed(conversation);
        for (const message of unsent) await writeImages(id, message);
        const head = nextHead(conversation);
        const next = (record: string, data: string): ChatRecord => ({ chat: id, id: record, revision: (revisions.get(place(id, record)) ?? 0) + 1, data });
        const records = [...unsent.map((message) => next(message.id, encodeMessage(message))), ...(head ? [next(id, encode(head))] : [])];
        const result = await send({
          chat: id, records,
          reply: { id: replyId, parentId: reply.parentId, createdAt: reply.createdAt, baseRevision: revisions.get(place(id, replyId)) ?? 0 },
        });
        if (result.created) {
          records.forEach(known);
          unsent.forEach(noteStored);
          if (head) heads.set(id, head);
        }
        return result;
      });
      writes = started.then(() => {}, (error) => noteBinned(id, error).catch(() => {}));
      enqueue(id, async () => { if (!find(id)?.binnedUntil) await writeChat(id).catch((error) => noteBinned(id, error)); });
      return started;
    },

    /** The only way a chat reaches storage: a temporary or empty one never does. */
    save(id: string) {
      const conversation = find(id);
      if (!conversation || conversation.temporary || conversation.binnedUntil || !(conversation.body || conversation.messages.length)) return;
      enqueue(id, () => writeChat(id).catch((error) => noteBinned(id, error)));
    },

    saveSettings: (settings: ChatSettings) =>
      enqueue(account, async () => void await put(account, account, settings, encode, (theirs, ours) => ({ ...theirs, ...ours }))),

    /** The chat is back in the list when this fails. */
    bin: (id: string) => enqueue(id, async () => {
      try {
        const binnedUntil = await storage.bin(id);
        // Unless it was taken out again meanwhile.
        update(id, (conversation) => conversation.binnedUntil ? { ...conversation, binnedUntil } : conversation);
      } catch (error) {
        update(id, (conversation) => ({ ...conversation, binnedUntil: undefined }));
        throw error;
      }
    }),

    /** Tells whether the chat is out of the bin, or `gone` for good. */
    restore: (id: string) => new Promise<"restored" | "gone" | "failed">((resolve) => enqueue(id, () => storage.restore(id).then(() => resolve("restored"), (error) => {
      resolve(error instanceof ChatError && error.kind === "notFound" ? "gone" : "failed");
    }))),

    /** Puts every chat into the bin, those this version cannot read included. */
    binAll: () => enqueue("all", async () => {
      for (const { chat, binnedUntil } of await storage.heads()) {
        if (chat === account || binnedUntil) continue;
        const until = await storage.bin(chat);
        update(chat, (conversation) => ({ ...conversation, binnedUntil: until }));
      }
    }),

    /** Deletes what is in the bin for good, chats this version cannot read included. */
    emptyBin: () => enqueue("bin", async () => {
      for (const { chat, binnedUntil } of await storage.heads()) if (binnedUntil) await storage.remove(chat);
    }),

    remove: (id: string) => enqueue(id, () => storage.remove(id)),

    /** Removes every chat, those this version cannot read included. */
    removeAll: () => enqueue("all", async () => {
      for (const { chat } of await storage.heads()) if (chat !== account) await storage.remove(chat);
      unsaved.clear();
    }),

    /** Resolves when everything changed so far is saved. */
    saved: () => writes,
  };
}
