// What the user wrote and the service does not have: the draft of each chat, the
// messages on their way, and those that wait: for the reply before them, or for
// the proof of the connection.
import { batch, effect, signal, untracked } from "nsh";
import { createDrafts, joinDrafts, type Kept, type Queued, type Sending, withoutDraft } from "./engine/drafts";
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

export function createUnsent({ engine, state, open, modelFor, takes, onLeft, onHeld, storage, device, loaded, tabs, signal: lifetime, onForget }: UnsentOptions) {
  const drafts = signal<ByPlace<ComposerDraft>>({});
  const written = signal(false);
  const queues = signal<ByPlace<readonly Queued[]>>({});
  /** Sent or about to be, and not known to be stored in the chat, by the place they were written in. */
  let sending: ByPlace<readonly Sending[]> = {};
  /** The edits that did not arrive, by the message they are to change. They stay in `sending`, and wait for the user in the place of that message. */
  const returned = signal<Readonly<Record<string, Sending>>>({});
  /** The queued messages that went out, or are about to, without a word of the user. */
  const alone = new Set<string>();
  /** The messages that never arrived and came back into a draft at the start, by its place. */
  let joined: ByPlace<readonly Sending[]> = {};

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
    return opened && createDrafts({ storage: opened, isStored: async (chat, id) => {
      // Mostly this device knows, and the service may be out of reach for long.
      const here = await storage.records([chat], undefined, true);
      return here.some((record) => record.id === id) || Boolean(await storage.record(chat, id));
    }, isThere: async (chat, id) => {
      const record = await storage.record(chat, id);
      return Boolean(record && !decodeMessage(record.data).erased);
    } });
  };
  let kept = device.then(recordsIn, (error: unknown) => {
    if (error instanceof KeyLost) startOver.set(error.startOver);
    return recordsIn(undefined);
  });
  const keptAt = (key: string): Kept => {
    const away = sending[key] ?? [];
    return { ...contentOf(drafts()[key] ?? NO_DRAFT), sending: away, queue: (queues()[key] ?? []).filter(({ id }) => !away.some((message) => message.id === id)) };
  };
  const keep = (key: string) => untracked(() => {
    if (conversationOf(key)?.temporary) return;
    const value = keptAt(key);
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

  const drop = (concerns: (message: Sending) => boolean) => {
    returned.update((all) => Object.values(all).some(concerns) ? Object.fromEntries(Object.entries(all).filter(([, message]) => !concerns(message))) : all);
    changeSending(concerns);
  };
  /** Takes these messages, and all that was written in the `emptied` places, off this device. Rejects when that fails, and they stay. */
  const takeOff = async (isGone: (message: Sending) => boolean, emptied: readonly string[] = []) => {
    const places = Object.keys({ ...drafts(), ...queues(), ...sending }).filter((key) => emptied.includes(key) || sending[key]?.some(isGone));
    const records = await kept;
    try {
      await Promise.all(places.map((key) => records?.replace(key, emptied.includes(key) ? { ...NO_DRAFT, sending: [], queue: [] }
        : { ...keptAt(key), sending: sending[key]!.filter((message) => !isGone(message)) })));
    } catch (error) {
      places.forEach(keep);
      throw error;
    }
  };
  /** Takes messages that the user deleted off this device, with all that came back of them. */
  const erase = (ids: readonly string[]) => untracked(async () => {
    const back = returned();
    // An edit that came back stands in the place of its message, and goes with it.
    const isGone = ({ id, edits }: Sending) => ids.includes(id) || Boolean(edits && ids.includes(edits) && back[edits]?.id === id);
    await takeOff(isGone);
    drop(isGone);
    for (const [key, messages] of Object.entries(joined)) for (const message of messages.filter(isGone)) changeDraft(key, (draft) => withoutDraft(draft, message));
  });

  /** Sends to a chat, and remembers the message at `key` until that chat has stored it. */
  const send = (key: string, chat: string, draft: Pick<ComposerDraft, "text" | "attachments" | "research">, model: string, suggested?: true) => {
    const message = { id: crypto.randomUUID(), ...contentOf(draft) };
    if (!engine.send({ ...message, suggested }, model, chat)) return false;
    if (!conversationOf(chat)?.temporary) sending = { ...sending, [key]: [...sending[key] ?? [], { ...message, chat }] };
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
    leaving.update((all) => new Set(all).add(id));
    if (!conversationOf(chat)?.temporary) sending = { ...sending, [key]: [...sending[key] ?? [], { id, ...contentOf(message), chat }] };
    keep(key);
    await kept.then((records) => records?.flush());
    // The app was closed: next time it is back in the message field, as its chat does not have it.
    if (lifetime.aborted) return;
    batch(() => {
      leaving.update((all) => new Set([...all].filter((other) => other !== id)));
      // Meanwhile the user may have taken it back, or the proof may be lost.
      const model = mayGo(key, chat, message);
      if (!model || !engine.send({ id, ...contentOf(message) }, model, chat)) {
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
      if (reply && running.delete(key)) {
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
  let asking: Promise<unknown> = Promise.resolve();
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
    const asked = storage.gone(keys).then((gone) => { if (gone.length && !lifetime.aborted) forget(gone); }, () => {});
    asking = Promise.all([asking, asked]);
    await asked;
  });

  /** Takes what was written for these chats, or for all, off this device for good. */
  const clear = (chats?: readonly string[]) => untracked(async () => {
    const gone = chats ?? [...Object.keys({ ...drafts(), ...queues(), ...sending }), ...Object.values(sending).flat().map(({ chat }) => chat)];
    await takeOff(({ chat }) => gone.includes(chat), gone);
    forget(gone);
    if (!chats) onForget?.();
  });

  /** Brings back those of these messages that never arrived. Until that is known they stay in `sending`, and so on this device. */
  const bringBack = async (key: string, messages: readonly Sending[]) => {
    const lost = await (await kept)?.lost(messages);
    if (!lost || lifetime.aborted) return;
    // Meanwhile one may have been deleted, been stored or got another wording.
    const isStill = ({ id }: Sending) => Boolean(sending[key]?.some((message) => message.id === id));
    const [edits, others] = [lost.edits.filter(isStill), lost.others.filter(isStill)];
    batch(() => {
      returned.update((all) => ({ ...all, ...Object.fromEntries(edits.map((edit) => [edit.edits!, edit])) }));
      joined = { ...joined, [key]: others };
      sending = { ...sending, [key]: (sending[key] ?? []).filter(({ id }) => edits.some((edit) => edit.id === id) || !messages.some((message) => message.id === id)) };
      // They come before what was typed since.
      if (others.length) changeDraft(key, (draft) => ({ ...draft, ...[...others].reverse().reduce<Pick<ComposerDraft, "text" | "attachments" | "research">>((after, message) => joinDrafts(message, after), draft), goesTo: undefined }));
      else keep(key);
    });
  };

  const found = kept.then((records) => records?.load());
  void found.then(async (found) => {
    if (!found || lifetime.aborted) return;
    batch(() => found.forEach(({ queue, sending: away, ...draft }, key) => {
      sending = { ...sending, [key]: [...away, ...sending[key] ?? []] };
      // Those just sent go first.
      queues.update((all) => ({ ...all, [key]: all[key]?.some(({ id }) => due().has(id)) ? [...all[key] ?? [], ...queue] : [...queue, ...all[key] ?? []] }));
      // What was typed before this was read comes after it.
      changeDraft(key, (typed) => ({ ...typed, ...joinDrafts(draft, typed), goesTo: undefined }));
    }));
    // Nobody may be looking, and then only now it is known which replies are waited for.
    engine.reconnect();
    for (const [key, { sending: away }] of found) if (away.length) void bringBack(key, away);
    await loaded;
    const { conversations, history } = engine.state();
    const missing = [...found.keys()].filter((key) => key !== NEW && !conversations.some(({ id }) => id === key));
    if (!missing.length || history.state !== "ready" || history.unreadable) return;
    // The list may be the one from before, or miss one whose deletion is not confirmed.
    await leaveWaiting(missing);
  }).catch(() => {});

  tabs?.hear((ids) => void found.then(() => erase(ids)).catch(() => {}), lifetime);

  const queue = () => queues()[place()] ?? [];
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
    /** Sends a message beside the draft, which stays. The draft at `key` gets the text back if it is lost: that for a new chat, unless the chat is open. `suggested`: a model proposed it. */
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
      const message: Sending = { id, text, attachments: attachmentsOf(original), chat, edits };
      sending = { ...sending, [key]: [...others.filter((other) => other !== before && !(edits && other.edits === edits)), message] };
      keep(key);
      await kept.then((records) => records?.flush());
      if (lifetime.aborted) return;
      if (!engine.edit(messageId, { id, text }, model, chat)) returned.update((all) => ({ ...all, [messageId]: message }));
    },
    endEdit,
    async erase(ids: readonly string[]) {
      await erase(ids);
      tabs?.tell(ids);
    },
    noteStored: (messageId: string) => drop(({ id }) => id === messageId),
    leave: leaveWaiting, forget, clear,
    flush: () => asking.then(() => kept).then((records) => records?.flush()),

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
      changeQueue(to, (all) => [...all, { id: crypto.randomUUID(), ...contentOf(drafts()[to]!), model }]);
      changeDraft(to, () => NO_DRAFT);
      return true;
    }),
    /** Keeps the draft on this device until the connection is proven, the models are known and those sent before it have gone. Then it goes by itself, before those that were held. */
    sendWhenProven: (chat = state().selectedId) => batch(() => {
      const key = place(chat);
      const { text, attachments } = drafts()[key] ?? NO_DRAFT;
      if (!text.trim() && !attachments.length) return false;
      const message = { id: crypto.randomUUID(), ...contentOf(drafts()[key]!), model: "" };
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
