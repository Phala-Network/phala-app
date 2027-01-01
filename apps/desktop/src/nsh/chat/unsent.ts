// What the user wrote and the service does not have: the draft of each chat, the
// messages on their way, and those that wait: for the reply before them, or for
// the proof of the connection.
import { batch, effect, signal, untracked } from "nsh";
import { createDrafts, joinDrafts, type Kept, type Queued, type Sending } from "./engine/drafts";
import type { ChatEngine } from "./engine/engine";
import { KeyLost } from "./engine/sealed";
import type { ChatStorage } from "./engine/storage";
import { decodeMessage } from "./engine/stored";
import { activePath, attachmentsOf } from "./engine/tree";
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
  draftId?: string;
  text: string;
  attachments: readonly Attachment[];
  reading: readonly Reading[];
  /** It asks for the plan of a research. */
  research?: true;
  /** The chat it was sent to while files were still being read. It goes there by itself once they are, unless the user changes it before. */
  goesTo?: string;
}

/** Why the queue of a chat does not go on by itself. `closed`: the app was closed meanwhile. `unverified`: the proof failed. `images`: the model reads none. */
type Hold = "stopped" | "failed" | "closed" | "unverified" | "images";

const NO_DRAFT: ComposerDraft = { text: "", attachments: [], reading: [] };
/** What of a draft becomes the message. */
const contentOf = ({ text, attachments, research }: Pick<ComposerDraft, "text" | "attachments" | "research">) => ({ text, attachments, ...research && { research } });
/** The place of the draft for a chat that does not exist yet. */
export const NEW = "new";

type ByPlace<T> = Readonly<Record<string, T>>;

/** Between the tabs of the app, which may show the same unsent messages. */
export interface ErasedNews {
  tell: (messages: readonly string[]) => void;
  /** Calls back with what another tab tells, until the signal ends it. */
  hear: (notice: (messages: readonly string[]) => void, until: AbortSignal) => void;
}

interface UnsentOptions {
  engine: Pick<ChatEngine, "send" | "edit" | "stop" | "state" | "reconnect">;
  state: () => ChatState;
  /** Whether messages can leave this device now. */
  open: () => boolean;
  /** The model that this chat goes on with, once the service has named its models. */
  modelFor: (chat: string) => string | undefined;
  /** Whether that model can read these. */
  takes: (chat: string, attachments: readonly Attachment[]) => boolean;
  /** The user left the new chat whose message waited for the proof. It is still in the queue there. */
  onLeft: () => void;
  /** The proof failed, and a draft that was to go once its files are read stays. */
  onHeld: () => void;
  /** A write failed after the device opened successfully. */
  onUnkept?: () => void;
  /** The chats, to see what they have stored. */
  storage: ChatStorage;
  /** This device's encrypted storage. */
  device: Promise<ChatStorage | undefined>;
  /** Resolves when the list of chats is read. */
  loaded: Promise<void>;
  /** Without it no other tab shows these messages. */
  tabs?: ErasedNews;
  signal: AbortSignal;
  /** What was written for these chats, or for all, is gone. */
  onForget?: (chats?: readonly string[]) => void;
}

export function createUnsent({ engine, state, open, modelFor, takes, onLeft, onHeld, onUnkept, storage, device, loaded, tabs, signal: lifetime, onForget }: UnsentOptions) {
  const drafts = signal<ByPlace<ComposerDraft>>({});
  const written = signal(false);
  const queues = signal<ByPlace<readonly Queued[]>>({});
  /** Sent or about to be, and not known to be stored in the chat, by the place they were written in. */
  let sending: ByPlace<readonly Sending[]> = {};
  /** The edits that did not arrive, by the message they are to change. They stay in `sending`, and wait for the user in the place of that message. */
  const returned = signal<Readonly<Record<string, Sending>>>({});
  /** The queued messages that went out, or are about to, without a word of the user. */
  const alone = new Set<string>();
  /** Sends from the previous session, until confirmed or explicitly taken back. */
  const pending = signal<readonly (Sending & { missing?: true })[]>([]);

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
  let aloneOnDevice: ChatStorage["alone"];
  const recordsIn = (opened: ChatStorage | undefined) => {
    aloneOnDevice = opened?.alone;
    lasting.set(Boolean(opened));
    return opened && createDrafts({
      storage: opened,
      onFailure: () => {
        if (lasting() && !lifetime.aborted) onUnkept?.();
        lasting.set(false);
      },
      onRecovered: (key, previous, id) => queues.update((all) => ({
        ...all, [key]: (all[key] ?? []).map((item) => item.id === previous ? { ...item, id, held: true } : item),
      })),
    });
  };
  let kept = device.then(recordsIn, (error: unknown) => {
    if (error instanceof KeyLost) startOver.set(error.startOver);
    return recordsIn(undefined);
  }).then(async (records) => {
    // Closing also waits for this local merge. No network request is part of it.
    const found = await records?.load();
    if (found) batch(() => found.forEach(({ queue, sending: away, ...draft }, key) => {
      sending = { ...sending, [key]: [...away, ...sending[key] ?? []] };
      pending.update((all) => [...all, ...away]);
      queues.update((all) => ({ ...all, [key]: all[key]?.some(({ id }) => due().has(id)) ? [...all[key] ?? [], ...queue] : [...queue, ...all[key] ?? []] }));
      drafts.update((all) => {
        const typed = all[key] ?? NO_DRAFT;
        return { ...all, [key]: { ...typed, draftId: typed.draftId ?? draft.draftId, ...joinDrafts(draft, typed), goesTo: undefined } };
      });
    }));
    return records;
  }).catch(() => recordsIn(undefined));
  const keptAt = (key: string): Kept => {
    const away = sending[key] ?? [];
    const draft = drafts()[key] ?? NO_DRAFT;
    return { draftId: draft.draftId, ...contentOf(draft), sending: away, queue: (queues()[key] ?? []).filter(({ id }) => !away.some((message) => message.id === id)) };
  };
  const keep = (key: string) => untracked(() => {
    if (conversationOf(key)?.temporary) return;
    void kept.then((records) => records?.keep(key, keptAt(key)));
  });
  const changeDraft = (key: string, update: (draft: ComposerDraft) => ComposerDraft) => {
    drafts.update((all) => {
      const before = all[key] ?? NO_DRAFT;
      const next = update(before);
      const changed = before.text !== next.text || before.attachments !== next.attachments || before.research !== next.research;
      const draftId = changed && (next.text || next.attachments.length) ? crypto.randomUUID() : next.draftId;
      return { ...all, [key]: { ...next, draftId } };
    });
    keep(key);
  };
  const changeQueue = (key: string, update: (queue: readonly Queued[]) => readonly Queued[]) => {
    queues.update((all) => ({ ...all, [key]: update(all[key] ?? []) }));
    keep(key);
  };
  // The request may still be waiting for the computer or a retry. A browser releases
  // this lock on tab close, even when the sender never got its receipt.
  const active = new Map<string, () => void>();
  const protect = (id: string) => {
    const done = new Promise<void>((resolve) => active.set(id, resolve));
    void kept.then(() => aloneOnDevice?.("send/" + id, () => done)).catch(() => {});
  };
  const release = (id: string) => {
    active.get(id)?.();
    active.delete(id);
  };
  lifetime.addEventListener("abort", () => active.forEach((_, id) => release(id)), { once: true });
  const changeSending = (concerns: (message: Sending) => boolean) => {
    for (const [key, messages] of Object.entries(sending)) {
      if (!messages.some(concerns)) continue;
      for (const message of messages) if (concerns(message)) release(message.id);
      sending = { ...sending, [key]: messages.filter((message) => !concerns(message)) };
      keep(key);
    }
  };

  const drop = (concerns: (message: Sending) => boolean) => {
    pending.update((all) => all.some(concerns) ? all.filter((message) => !concerns(message)) : all);
    returned.update((all) => Object.values(all).some(concerns) ? Object.fromEntries(Object.entries(all).filter(([, message]) => !concerns(message))) : all);
    changeSending(concerns);
  };
  /** Takes messages that the user deleted off this device, with all that came back of them. */
  const erase = (ids: readonly string[]) => untracked(async () => {
    const isGone = ({ id, edits }: Sending) => ids.includes(id) || Boolean(edits && ids.includes(edits));
    await (await kept)?.remove(isGone, []);
    drop(isGone);
  });

  /** Sends to a chat, and remembers the message at `key` until that chat has stored it. */
  const send = (key: string, chat: string, draft: Pick<ComposerDraft, "text" | "attachments" | "research">, model: string, suggested?: true) => {
    const message = { id: crypto.randomUUID(), ...contentOf(draft) };
    if (!engine.send({ ...message, suggested }, model, chat)) return false;
    if (!conversationOf(chat)?.temporary) {
      protect(message.id);
      sending = { ...sending, [key]: [...sending[key] ?? [], { ...message, chat }] };
    }
    return true;
  };

  /** Chats whose reply was being written when last seen. */
  const running = new Set<string>();
  /**
   * The messages that may go by themselves, each with its chat. This is never kept, so after a reload nothing goes
   * by itself, unless a reply still being written ends whole. It also ends when a proof fails and while a reply is written: then the end of that reply decides.
   */
  const due = signal<ReadonlyMap<string, string>>(new Map());
  /** The messages that are being noted as on their way. */
  const leaving = signal<ReadonlySet<string>>(new Set());
  /** Chats whose reply is stopped to make way for the next message, or whose next message was written after Stop. */
  const hurried = new Set<string>();
  /** The queued message being changed. It is not sent meanwhile. */
  const editing = signal<string | undefined>(undefined);
  const allow = ({ id }: Queued, chat: string) => due.update((all) => new Map(all).set(id, chat));
  const disallow = (messages: readonly Queued[]) => {
    if (messages.some(({ id }) => due().has(id))) due.update((all) => new Map([...all].filter(([id]) => !messages.some((message) => message.id === id))));
  };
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
  /** The model that this message can go to now, if it can. */
  const mayGo = (key: string, chat: string, message: Queued) => {
    const conversation = conversationOf(chat);
    if (!open() || due().get(message.id) !== chat || !queues()[key]?.includes(message) || editing() === message.id) return undefined;
    // The engine takes none for these, nor while a reply is written.
    if (!conversation || conversation.body || conversation.behind || conversation.binnedUntil || isOpen(lastReply(chat))) return undefined;
    if (key === NEW && place(chat) !== NEW) return undefined;
    return message.model || modelFor(chat);
  };
  /** Notes on this device that the message is on its way, and only then sends it: so one that has gone is not in the queue again after a reload. */
  const leave = async (key: string, chat: string, message: Queued) => {
    const { id } = message;
    // Another tab sent it from the same queue.
    if (conversationOf(chat)?.messages.some((other) => other.id === id)) return changeQueue(key, (all) => all.filter((other) => other.id !== id));
    leaving.update((all) => new Set(all).add(id));
    if (!conversationOf(chat)?.temporary) {
      protect(id);
      sending = { ...sending, [key]: [...sending[key] ?? [], { id, ...contentOf(message), chat }] };
    }
    keep(key);
    await kept.then((records) => records?.flush());
    // If the app closed here, the next start checks this message like any other send.
    if (lifetime.aborted) return;
    batch(() => {
      leaving.update((all) => new Set([...all].filter((other) => other !== id)));
      // Meanwhile the user may have taken it back, or the proof may be lost.
      const model = mayGo(key, chat, message);
      if (!model || !engine.send({ id, ...contentOf(message) }, model, chat)) {
        release(id);
        if (model) disallow([message]);
        sending = { ...sending, [key]: (sending[key] ?? []).filter((other) => other.id !== id) };
        return keep(key);
      }
      running.add(chat);
      const rest = queues()[key]!.filter((other) => other !== message);
      if (key === chat) return changeQueue(key, () => rest);
      // What else was written on the page of the new chat goes on in it.
      const { [key]: _queue, ...queued } = queues();
      const { [key]: draft = NO_DRAFT, ...written } = drafts();
      queues.set({ ...queued, [chat]: rest });
      drafts.set({ ...written, [chat]: draft });
      keep(chat);
      keep(key);
    });
  };
  effect(() => {
    const waiting = Object.entries(queues()).filter(([, queue]) => queue.length);
    for (const [key, queue] of waiting) {
      const reply = lastReply(key);
      if (isOpen(reply)) {
        running.add(key);
        untracked(() => disallow(queue));
        continue;
      }
      if (reply && running.delete(key) && (!queue[0]?.held || hurried.has(key))) {
        const whole = reply.status === "done" && !reply.truncated;
        const wanted = hurried.delete(key);
        if (whole && !wanted) alone.add(queue[0]!.id);
        if (wanted || whole) untracked(() => allow(queue[0]!, key));
      }
      const next = queue.find(({ id }) => due().has(id));
      if (!next) continue;
      const chat = due().get(next.id)!;
      const conversation = conversationOf(chat);
      // Leaving a new chat ends it.
      const left = key === NEW && (!conversation || place(chat) !== NEW);
      if (left || conversation?.binnedUntil || !readable(chat, next)) {
        untracked(() => { disallow(queue); if (left) onLeft(); });
        continue;
      }
      if (!leaving().has(next.id) && mayGo(key, chat, next)) untracked(() => void leave(key, chat, next));
    }
  });
  effect(() => {
    if (!failed()) return;
    const waits = Object.values(drafts()).some(({ goesTo }) => goesTo);
    if (due().size) untracked(() => due.set(new Map()));
    if (waits) untracked(() => {
      drafts.update((all) => Object.fromEntries(Object.entries(all).map(([key, draft]) => [key, { ...draft, goesTo: undefined }])));
      onHeld();
    });
  });

  const forget = (keys: readonly string[]) => batch(() => {
    drop(({ chat }) => keys.includes(chat));
    for (const key of keys) {
      const { [key]: _sent, ...others } = sending;
      sending = others;
      drafts()[key]?.reading.forEach(({ cancel }) => cancel());
      queues.update(({ [key]: _queue, ...rest }) => rest);
      changeDraft(key, () => NO_DRAFT);
    }
    onForget?.(keys);
  });

  /** Chats that are gone from the list. */
  const away = signal<ReadonlySet<string>>(new Set());
  const isAway = (key: string) => away().has(key) && !conversationOf(key);
  /** These chats are gone. What was written for them stays on this device as long as they can be brought back, and nothing of it goes by itself. */
  const leaveWaiting = (keys: readonly string[]) => untracked(async () => {
    if (!storage.gone) return forget(keys);
    away.update((all) => new Set([...all, ...keys]));
    for (const key of keys) {
      running.delete(key);
      hurried.delete(key);
      disallow(queues()[key] ?? []);
      drafts.update((all) => all[key]?.goesTo ? { ...all, [key]: { ...all[key]!, goesTo: undefined } } : all);
    }
    // Without an answer the next start asks again.
    await storage.gone(keys).then((gone) => { if (gone.length && !lifetime.aborted) forget(gone); }, () => {});
  });

  /** Takes what was written for these chats, or for all, off this device for good. */
  const clear = (chats?: readonly string[]) => untracked(async () => {
    const records = await kept;
    const gone = chats ?? [...Object.keys({ ...drafts(), ...queues(), ...sending }), ...Object.values(sending).flat().map(({ chat }) => chat)];
    await records?.remove(({ chat }) => gone.includes(chat), gone);
    forget(gone);
    if (!chats) onForget?.();
  });

  /** A late answer belongs only to this attempt and this message. */
  const check = async (message: Sending, recoverIn?: string) => {
    const { chat, id, edits } = message;
    // Another tab may still be sending it. Until that ends, it is not offered here to be sent again.
    if (aloneOnDevice) {
      await aloneOnDevice("send/" + id, async () => {});
      if (lifetime.aborted || !pending().includes(message)) return;
    }
    const here = await storage.records([chat], undefined, true);
    if (lifetime.aborted || !pending().includes(message)) return;
    const local = here.find((item) => item.chat === chat && item.id === id);
    if (local) return drop((item) => item.id === id);
    // An offline edit can already be shown at its original. It still needs a receipt.
    const before = edits && here.find((item) => item.chat === chat && item.id === edits);
    if (edits && before && !decodeMessage(before.data).erased) returned.update((all) => ({ ...all, [edits]: message }));
    const stored = await storage.record(chat, id);
    if (stored && (stored.chat !== chat || stored.id !== id)) return;
    const original = !stored && edits ? await storage.record(chat, edits) : undefined;
    if (original && (original.chat !== chat || original.id !== edits)) return;
    // An absent first chat may never have been created. Only a deletion is evidence it existed.
    const deleted = !stored && !conversationOf(chat) && sending[NEW]?.some((item) => item.id === id)
      && (await storage.removed?.())?.chats.some((item) => item.chat === chat);
    if (lifetime.aborted || !pending().includes(message)) return;
    if (stored || deleted || (original && decodeMessage(original.data).erased)) return drop((item) => item.id === id);
    if (original && edits) {
      pending.update((all) => all.filter((item) => item !== message));
      returned.update((all) => ({ ...all, [edits]: message }));
    } else {
      if (edits) returned.update(({ [edits]: _, ...others }) => others);
      if (recoverIn === state().selectedId && visible().includes(message)) return batch(() => {
        changeDraft(place(), (draft) => ({ ...draft, ...joinDrafts(message, draft), goesTo: undefined }));
        drop((item) => item.id === id);
      });
      pending.update((all) => all.map((item) => item === message ? { ...item, missing: true } : item));
    }
  };
  const checkEach = () => {
    for (const message of pending()) void check(message).catch(() => {});
  };
  let connected = false;
  effect(() => {
    const now = open();
    if (now && !connected && !lifetime.aborted) untracked(checkEach);
    connected = now;
  });
  void kept.then(async (records) => {
    if (!records || lifetime.aborted) return;
    engine.reconnect();
    checkEach();
    const keys = Object.keys(queues());
    await loaded;
    const { conversations, history } = engine.state();
    const missing = keys.filter((key) => key !== NEW && !conversations.some(({ id }) => id === key));
    if (!missing.length || history.state !== "ready" || history.unreadable) return;
    await leaveWaiting(missing);
  }).catch(() => {});

  tabs?.hear((ids) => void erase(ids).catch(() => {}), lifetime);

  const queue = () => queues()[place()] ?? [];
  // A first send whose chat never came into existence stays separate on the new chat page.
  const visible = () => pending().filter(({ chat, id }) => chat === state().selectedId || (
    place() === NEW && state().history.state === "ready" && !conversationOf(chat) && sending[NEW]?.some((item) => item.id === id)
  ));
  /** The user gave up an edit that had come back, or sends it again. */
  const endEdit = (messageId: string) => {
    const edit = returned()[messageId];
    if (edit) drop(({ id }) => id === edit.id);
  };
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
      written.set(true);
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
    /** Whether anything here has not reached a chat yet, but for what waits for a chat that is gone. */
    any: () => Object.entries({ ...sending, ...queues(), ...drafts() }).some(([key]) => !isAway(key)
      && (sending[key]?.length || queues()[key]?.length || drafts()[key]?.text.trim() || drafts()[key]?.attachments.length)),
    /** Whether this queued message went out at the end of a reply, and not because the user said so then. */
    wentAlone: (id: string) => alone.has(id),
    /** Whether a message waits for the reply of a chat. */
    waiting: (chat: string) => Boolean(queues()[chat]?.length),
    /** Whether something was written since the app opened. */
    written,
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
    /** Sends a message beside the draft, which stays. */
    sendTo(chat: string, text: string, model: string, key = NEW, suggested?: true) {
      const sent = send(key, chat, { text, attachments: [] }, model, suggested);
      if (sent) keep(key);
      return sent;
    },
    returned,
    /** Notes an edit on this device, and only then sends it. */
    async edit(messageId: string, text: string, model: string) {
      const chat = state().selectedId;
      const original = conversationOf(chat)?.messages.find(({ id }) => id === messageId);
      if (!original) return;
      endEdit(messageId);
      const id = crypto.randomUUID();
      if (conversationOf(chat)!.temporary) return void engine.edit(messageId, { id, text }, model, chat);
      const key = Object.keys(sending).find((place) => sending[place]!.some((message) => message.id === messageId)) ?? chat;
      const others = sending[key] ?? [];
      const before = others.find((message) => message.id === messageId);
      // One that never arrived has no place to come back to: the new wording takes it over.
      const edits = before ? before.edits : messageId;
      for (const other of others) if (other === before || (edits && other.edits === edits)) release(other.id);
      protect(id);
      pending.update((all) => all.filter((item) => item.id !== messageId && !(edits && item.edits === edits)));
      const message: Sending = { id, text, attachments: attachmentsOf(original), chat, edits };
      sending = { ...sending, [key]: [...others.filter((other) => other !== before && !(edits && other.edits === edits)), message] };
      keep(key);
      await kept.then((records) => records?.flush());
      if (lifetime.aborted) return;
      if (!engine.edit(messageId, { id, text }, model, chat)) {
        release(id);
        returned.update((all) => ({ ...all, [messageId]: message }));
      }
    },
    endEdit,
    async erase(ids: readonly string[]) {
      await erase(ids);
      tabs?.tell(ids);
    },
    noteStored: (messageId: string) => drop(({ id }) => id === messageId),
    leave: leaveWaiting, forget, clear,
    flush: () => kept.then((records) => records?.flush()),
    pending: visible,
    async takeBack(id: string) {
      const message = visible().find((item) => item.id === id && item.missing);
      if (!message) return;
      const checking = { ...message, missing: undefined };
      pending.update((all) => all.map((item) => item === message ? checking : item));
      await check(checking, state().selectedId).catch(() => {});
      // Without an answer it is as it was.
      pending.update((all) => all.map((item) => item === checking ? message : item));
    },

    /** Whether the chat takes no message yet, so the next one waits. */
    writing: (chat?: string) => isOpen(lastReply(place(chat))),
    /** Whether a message to the chat is being noted, and goes in a moment. */
    going: (chat?: string) => Boolean(queues()[place(chat)]?.some(({ id }) => leaving().has(id))),
    /** The messages that wait for the reply of the open chat. */
    queue, editing,
    /** Why they do not go on by themselves, if they do not. */
    hold: (): Hold | undefined => {
      const chat = place();
      const reply = lastReply(chat);
      const [next] = queue();
      if (!next || queue().some(({ id }) => due().has(id)) || isOpen(reply)) return undefined;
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
      // Written after Stop, it does not wait for the user again.
      if (!queues()[to]?.length) lastReply(to)?.run.state === "cancelling" ? hurried.add(to) : hurried.delete(to);
      changeQueue(to, (all) => [...all, { id: crypto.randomUUID(), draftId: drafts()[to]?.draftId, ...contentOf(drafts()[to]!), model }]);
      changeDraft(to, () => NO_DRAFT);
      return true;
    }),
    /** Keeps the draft on this device until the connection is proven, the models are known and those sent before it have gone. Then it goes by itself, before those that were held. */
    sendWhenProven: (chat = state().selectedId) => batch(() => {
      const key = place(chat);
      const { text, attachments } = drafts()[key] ?? NO_DRAFT;
      if (!text.trim() && !attachments.length) return false;
      const message = { id: crypto.randomUUID(), draftId: drafts()[key]?.draftId, ...contentOf(drafts()[key]!), model: "" };
      changeQueue(key, (all) => {
        const at = all.findLastIndex(({ id }) => due().has(id)) + 1;
        return [...all.slice(0, at), message, ...all.slice(at)];
      });
      changeDraft(key, () => NO_DRAFT);
      asked = performance.now();
      allow(message, chat);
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
      const [next] = queue();
      if (next) alone.delete(next.id);
      if (!isOpen(lastReply(chat))) return next && allow(next, state().selectedId);
      hurried.add(chat);
      engine.stop();
    }),
  };
}
