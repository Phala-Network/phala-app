// What the user wrote and the service does not have: the draft of each chat, the
// messages on their way, and those that wait: for the reply before them, or for
// the proof of the connection.
import { batch, effect, signal, untracked } from "nsh";
import { createDrafts, joinDrafts, type Kept, type Queued, type Sending } from "./engine/drafts";
import type { ChatEngine } from "./engine/engine";
import { KeyLost } from "./engine/sealed";
import type { ChatStorage } from "./engine/storage";
import { activePath } from "./engine/tree";
import type { AssistantMessage, Attachment, ChatState } from "./engine/types";

/** A file whose text is not read yet, or what a picker of the system has yet to give. */
export interface Reading {
  id: string;
  name: string;
  /** Pages so far, when they are counted. */
  pages?: { read: number; of: number };
  /** The picker is open, or prepares what was chosen: it does not tell which. */
  picking?: boolean;
  cancel: () => void;
}

export interface ComposerDraft {
  text: string;
  attachments: readonly Attachment[];
  reading: readonly Reading[];
  /** The chat it was sent to while files were still being read. It goes there by itself once they are, unless the user changes it before. */
  goesTo?: string;
}

/** Why the queue of a chat does not go on by itself. `closed`: the app was closed meanwhile. `unverified`: the proof failed. `images`: the model reads none. */
export type Hold = "stopped" | "failed" | "closed" | "unverified" | "images";

const NO_DRAFT: ComposerDraft = { text: "", attachments: [], reading: [] };
/** The place of the draft for a chat that does not exist yet. */
const NEW = "new";

type ByPlace<T> = Readonly<Record<string, T>>;

interface UnsentOptions {
  engine: Pick<ChatEngine, "send" | "stop" | "state" | "reconnect">;
  state: () => ChatState;
  /** Whether messages can leave this device now. */
  open: () => boolean;
  /** The model that this chat goes on with, once the service has named its models. */
  modelFor: (chat: string) => string | undefined;
  /** Whether that model can read these. */
  takes: (chat: string, attachments: readonly Attachment[]) => boolean;
  /** The user left the new chat whose message waited for the proof. It is still in the queue there. */
  onLeft: () => void;
  /** The chats, to see what they have stored. */
  storage: ChatStorage;
  /** This device's encrypted storage. */
  device: Promise<ChatStorage | undefined>;
  /** Resolves when the list of chats is read. */
  loaded: Promise<void>;
  signal: AbortSignal;
  /** What was written for these chats, or for all, is gone. */
  onForget?: (chats?: readonly string[]) => void;
}

export function createUnsent({ engine, state, open, modelFor, takes, onLeft, storage, device, loaded, signal: lifetime, onForget }: UnsentOptions) {
  const drafts = signal<ByPlace<ComposerDraft>>({});
  let written = false;
  const queues = signal<ByPlace<readonly Queued[]>>({});
  /** Sent, and not known to be stored in the chat, by the place they were written in. */
  let sending: ByPlace<readonly Sending[]> = {};

  const conversationOf = (id: string) => state().conversations.find((conversation) => conversation.id === id);
  // Chats not written in share one draft, as only one of them is kept.
  const place = (chat = state().selectedId) => {
    const conversation = conversationOf(chat);
    return conversation?.messages.length || conversation?.body || conversation?.temporary ? chat : NEW;
  };

  /** Whether this device keeps what is written here. Unset until that is known. */
  const lasting = signal<boolean | undefined>(undefined);
  /** Set when what was kept before cannot be read any more, and only deleting it lets anything be kept. */
  const startOver = signal<(() => Promise<ChatStorage>) | undefined>(undefined);
  const recordsIn = (opened: ChatStorage | undefined) => {
    lasting.set(Boolean(opened));
    return opened && createDrafts({ storage: opened, isStored: async (chat, id) => Boolean(await storage.record(chat, id)) });
  };
  let kept = device.then(recordsIn, (error: unknown) => {
    if (error instanceof KeyLost) startOver.set(error.startOver);
    return recordsIn(undefined);
  });
  const keep = (key: string) => untracked(() => {
    if (conversationOf(key)?.temporary) return;
    const { text, attachments } = drafts()[key] ?? NO_DRAFT;
    const value: Kept = { text, attachments, sending: sending[key] ?? [], queue: queues()[key] ?? [] };
    void kept.then((records) => records?.keep(key, value));
  });
  const changeDraft = (key: string, update: (draft: ComposerDraft) => ComposerDraft) => {
    drafts.update((all) => ({ ...all, [key]: update(all[key] ?? NO_DRAFT) }));
    keep(key);
  };
  const changeQueue = (key: string, update: (queue: readonly Queued[]) => readonly Queued[]) => {
    queues.update((all) => ({ ...all, [key]: update(all[key] ?? []) }));
    keep(key);
  };
  const changeSending = (concerns: (message: Sending) => boolean) => {
    for (const [key, messages] of Object.entries(sending)) {
      if (!messages.some(concerns)) continue;
      sending = { ...sending, [key]: messages.filter((message) => !concerns(message)) };
      keep(key);
    }
  };

  /** Sends to a chat, and remembers the message at `key` until that chat has stored it. */
  const send = (key: string, chat: string, { text, attachments }: Pick<ComposerDraft, "text" | "attachments">, model: string) => {
    const message = { id: crypto.randomUUID(), text, attachments };
    if (!engine.send(message, model, chat)) return false;
    if (!conversationOf(chat)?.temporary) sending = { ...sending, [key]: [...sending[key] ?? [], { ...message, chat }] };
    return true;
  };

  /** Chats whose reply was being written when last seen. */
  const running = new Set<string>();
  /** Places whose next message goes as soon as it can. */
  const due = signal<ReadonlySet<string>>(new Set());
  /** Chats whose reply is stopped to make way for the next message. */
  const hurried = new Set<string>();
  /** The queued message being changed. It is not sent meanwhile. */
  const editing = signal<string | undefined>(undefined);
  const setDue = (key: string, value: boolean) => {
    if (due().has(key) === value) return;
    const next = new Set(due());
    if (value) next.add(key);
    else next.delete(key);
    due.set(next);
  };
  /** The chat that the messages waiting at `NEW` were sent to. Leaving it ends it. */
  let fresh: string | undefined;
  const chatAt = (key: string) => key !== NEW ? key : fresh && conversationOf(fresh) && place(fresh) === NEW ? fresh : undefined;
  /** When a message was last sent before the proof, by `performance.now()`. */
  let asked = 0;
  const failed = () => state().channel.state === "failed";
  /** A message without a model was sent before the models were known, and goes to the one shown by then. */
  const readable = (chat: string, { model, attachments }: Queued) => Boolean(model) || takes(chat, attachments);
  const lastReply = (chat: string) => {
    const conversation = conversationOf(chat);
    const last = conversation && activePath(conversation).at(-1);
    return last?.role === "assistant" ? last : undefined;
  };
  /** The service still works on a reply whose text is complete, and takes one run for each chat. */
  const isOpen = (reply: AssistantMessage | undefined) => Boolean(reply && reply.run.state !== "over" && reply.status !== "error");
  effect(() => {
    const waiting = Object.entries(queues()).filter(([, queue]) => queue.length);
    for (const [key, [next]] of waiting) {
      const reply = lastReply(key);
      if (isOpen(reply)) {
        running.add(key);
        continue;
      }
      if (reply && running.delete(key)) {
        const whole = reply.status === "done" && !reply.truncated;
        if (hurried.delete(key) || whole) untracked(() => setDue(key, true));
      }
      if (!due().has(key)) continue;
      const chat = chatAt(key);
      // After a failed proof nothing goes by itself, also not when a later one passes.
      if (!chat || failed() || !readable(chat, next!)) {
        untracked(() => { setDue(key, false); if (!chat) onLeft(); });
        continue;
      }
      const model = next!.model || modelFor(chat);
      if (!open() || !model || editing() === next!.id) continue;
      untracked(() => batch(() => {
        if (!send(key, chat, next!, model)) return;
        setDue(key, false);
        running.add(chat);
        if (key === chat) changeQueue(key, (queue) => queue.slice(1));
        else {
          // What else was written on the page of the new chat goes on in it.
          const { [key]: queue = [], ...queued } = queues();
          const { [key]: draft = NO_DRAFT, ...written } = drafts();
          queues.set({ ...queued, [chat]: queue.slice(1) });
          drafts.set({ ...written, [chat]: draft });
          keep(chat);
          keep(key);
        }
        // At once: after a reload it would be in the queue again, and go twice.
        void kept.then((records) => records?.flush());
      }));
    }
  });

  const forget = (keys: readonly string[]) => batch(() => {
    changeSending(({ chat }) => keys.includes(chat));
    for (const key of keys) {
      const { [key]: _sent, ...others } = sending;
      sending = others;
      drafts()[key]?.reading.forEach(({ cancel }) => cancel());
      queues.update(({ [key]: _queue, ...rest }) => rest);
      changeDraft(key, () => NO_DRAFT);
    }
    onForget?.(keys);
  });

  void kept.then(async (records) => {
    const found = await records?.load();
    if (!found || lifetime.aborted) return;
    batch(() => found.forEach(({ queue, ...draft }, key) => {
      // One just sent does not make those from before go first.
      queues.update((all) => ({ ...all, [key]: due().has(key) ? [...all[key] ?? [], ...queue] : [...queue, ...all[key] ?? []] }));
      // What was typed before this was read comes after it.
      changeDraft(key, (typed) => ({ ...typed, ...joinDrafts(draft, typed), goesTo: undefined }));
    }));
    // Nobody may be looking, and then only now it is known which replies are waited for.
    engine.reconnect();
    await loaded;
    const { conversations, history } = engine.state();
    const missing = [...found.keys()].filter((key) => key !== NEW && !conversations.some(({ id }) => id === key));
    if (!missing.length || history.state !== "ready" || history.unreadable) return;
    // The list may be the one from before.
    const there = new Set((await storage.heads()).map(({ chat }) => chat));
    forget(missing.filter((key) => !there.has(key)));
  }).catch(() => {});

  const queue = () => queues()[place()] ?? [];
  return {
    lasting, startOver,
    /** Deletes what this device cannot read any more, and keeps all that is written from now on. */
    async keepAgain() {
      const opened = await startOver()!();
      kept = Promise.resolve(recordsIn(opened));
      startOver.set(undefined);
      for (const key of new Set([...Object.keys(drafts()), ...Object.keys(queues()), ...Object.keys(sending)])) keep(key);
    },
    /** Whether both chats have the same draft. */
    together: (chat: string, other: string) => place(chat) === place(other),
    // For the open chat unless another is named, here and below.
    draft: (chat?: string) => drafts()[place(chat)] ?? NO_DRAFT,
    writeDraft(update: (draft: ComposerDraft) => ComposerDraft, chat?: string) {
      written = true;
      changeDraft(place(chat), (draft) => {
        const next = update(draft);
        const isSame = next.text === draft.text && next.attachments === draft.attachments && next.reading === draft.reading;
        return isSame ? next : { ...next, goesTo: undefined };
      });
    },
    /** Sends the draft once its files are read: `whole` names the chat then. */
    sendWhenRead: (chat: string) => changeDraft(place(chat), (draft) => ({ ...draft, goesTo: chat })),
    /** The draft stays, also when its files are read. */
    holdBack: (chat: string) => drafts.update((all) => Object.fromEntries(Object.entries(all).map(([key, draft]) => [key, draft.goesTo === chat ? { ...draft, goesTo: undefined } : draft]))),
    /** Whether a message waits for this file. */
    waitsFor: (id: string) => Object.values(drafts()).some(({ goesTo, reading }) => goesTo && reading.some((item) => item.id === id)),
    /** The chats whose draft waits no longer: its files are read, or the user left the new chat that it was written in, which ends that chat. */
    whole: () => Object.entries(drafts()).flatMap(([key, { goesTo, reading }]) => goesTo && (!reading.length || (key === NEW && !conversationOf(goesTo))) ? [goesTo] : []),
    /** Whether anything here has not reached a chat yet. */
    any: () => Object.values(sending).some(({ length }) => length) || Object.values(queues()).some(({ length }) => length)
      || Object.values(drafts()).some(({ text, attachments }) => text.trim() || attachments.length),
    /** Whether a message waits for the reply of a chat. */
    waiting: (chat: string) => Boolean(queues()[chat]?.length),
    /** Whether something was written since the app opened. */
    written: () => written,
    /** Changes the draft a file is being read for, whichever chat is open by then. A file taken off it changes nothing. Returns whether it is still there. */
    writeReading(id: string, update: (draft: ComposerDraft) => ComposerDraft): boolean {
      const key = Object.keys(drafts()).find((key) => drafts()[key]!.reading.some((reading) => reading.id === id));
      if (key !== undefined) changeDraft(key, update);
      return key !== undefined;
    },
    /** Sends the draft and empties the field. The draft itself is kept until its chat has stored the message. */
    sendDraft: (model: string, chat = state().selectedId) => batch(() => {
      const from = place(chat);
      if (!send(from, chat, drafts()[from] ?? NO_DRAFT, model)) return false;
      drafts.update(({ [from]: _sent, ...others }) => ({ ...others, [chat]: NO_DRAFT }));
      keep(from);
      return true;
    }),
    /** Sends a message to a chat that is not open. The draft for a new chat stays, and gets the text back if it is lost. */
    sendTo(chat: string, text: string, model: string) {
      const sent = send(NEW, chat, { text, attachments: [] }, model);
      if (sent) keep(NEW);
      return sent;
    },
    noteStored: (messageId: string) => changeSending(({ id }) => id === messageId),
    forget,
    forgetAll() {
      sending = {};
      forget([NEW, ...Object.keys(drafts()), ...Object.keys(queues())]);
      onForget?.();
    },
    flush: () => kept.then((records) => records?.flush()),

    /** Whether the chat takes no message yet, so the next one waits. */
    writing: (chat?: string) => isOpen(lastReply(place(chat))),
    /** The messages that wait for the reply of the open chat. */
    queue, editing,
    /** Why they do not go on by themselves, if they do not. */
    hold: (): Hold | undefined => {
      const chat = place();
      const reply = lastReply(chat);
      const [next] = queue();
      if (!next || due().has(chat) || isOpen(reply)) return undefined;
      if (failed()) return "unverified";
      if (!readable(state().selectedId, next)) return "images";
      // The reply they waited for was deleted.
      if (!reply) return "closed";
      return reply.status === "stopped" ? "stopped" : reply.status === "done" && !reply.truncated ? "closed" : "failed";
    },
    /** Puts the draft at the end of the queue. */
    enqueueDraft: (model: string, chat?: string) => batch(() => {
      const to = place(chat);
      const { text, attachments } = drafts()[to] ?? NO_DRAFT;
      if (!text.trim() && !attachments.length) return false;
      changeQueue(to, (all) => [...all, { id: crypto.randomUUID(), text, attachments, model }]);
      changeDraft(to, () => NO_DRAFT);
      return true;
    }),
    /** Keeps the draft on this device until the connection is proven and the models are known. Then it goes by itself, before those that were held. */
    sendWhenProven: (chat = state().selectedId) => batch(() => {
      const key = place(chat);
      const { text, attachments } = drafts()[key] ?? NO_DRAFT;
      if (!text.trim() && !attachments.length) return false;
      const message = { id: crypto.randomUUID(), text, attachments, model: "" };
      changeQueue(key, (all) => due().has(key) ? [...all, message] : [message, ...all]);
      changeDraft(key, () => NO_DRAFT);
      if (key === NEW) fresh = chat;
      asked = performance.now();
      setDue(key, true);
      return true;
    }),
    /** For how many milliseconds the message sent last has waited for the proof. */
    waited: () => performance.now() - asked,
    changeQueued: (id: string, text: string) => changeQueue(place(), (all) => all.map((item) => item.id === id ? { ...item, text } : item)),
    removeQueued: (id: string) => changeQueue(place(), (all) => all.filter((item) => item.id !== id)),
    moveQueued: (id: string, step: number) => changeQueue(place(), (all) => {
      const from = all.findIndex((item) => item.id === id);
      const rest = all.filter((item) => item.id !== id);
      return from < 0 ? all : [...rest.slice(0, Math.max(0, from + step)), all[from]!, ...rest.slice(Math.max(0, from + step))];
    }),
    /** Sends one before all others, and stops the reply being written for it. Without an id the first. */
    sendQueued: (id?: string) => batch(() => {
      const chat = place();
      if (id) changeQueue(chat, (all) => [...all.filter((item) => item.id === id), ...all.filter((item) => item.id !== id)]);
      if (chat === NEW) fresh = state().selectedId;
      if (!isOpen(lastReply(chat))) return setDue(chat, true);
      hurried.add(chat);
      engine.stop();
    }),
  };
}
