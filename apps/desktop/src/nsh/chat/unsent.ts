// What the user wrote and the service does not have: the draft of each chat, the
// messages on their way, and those that wait: for the reply before them, or for
// the proof of the connection.
import { batch, computed, effect, signal, untracked } from "nsh";
import { createRecords, forked, joinDrafts, lockOf, sameWords, type Taken, takenOf, type Unsent, withoutTaken } from "./engine/drafts";
import { type ChatEngine, draftParts } from "./engine/engine";
import { KeyLost } from "./engine/sealed";
import type { ChatStorage } from "./engine/storage";
import { decodeMessage } from "./engine/stored";
import { activePath, attachmentsOf } from "./engine/tree";
import type { AssistantMessage, Attachment, ChatState, UserMessage } from "./engine/types";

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

/** A message that was not sent yet, with what only this window knows of it. */
export interface Waiting extends Unsent {
  /** This window is sending it. */
  mine?: true;
  /** The service does not have it. */
  missing?: true;
  /** An edit that is shown at its original, and `back` once it is known that it did not arrive. */
  offered?: true;
  back?: true;
  suggested?: true;
}

/** Why the queue of a chat does not go on by itself. `closed`: the app was closed meanwhile. `unverified`: the proof failed. `images`: the model reads none. */
type Hold = "stopped" | "failed" | "closed" | "unverified" | "images" | "picture";

const NO_DRAFT: ComposerDraft = { text: "", attachments: [], reading: [] };
/** What of a draft becomes the message. */
const contentOf = ({ text, attachments, research }: Pick<ComposerDraft, "text" | "attachments" | "research">) => ({ text, attachments, ...research && { research } });
/** A picture that this device has no more, or cannot read now. */
const lacksData = (part: Attachment) => part.type === "image" && !part.dataUrl;
/** How long a message waits to be noted on a device that does not answer, in milliseconds. */
const NOTED_WITHIN = 2000;
/** The pause between two writes, and the first one before what failed is tried again. */
const PAUSE = 300;
const AGAIN = 2000;
/** The place of the draft for a chat that does not exist yet. */
export const NEW = "new";

type ByPlace<T> = Readonly<Record<string, T>>;

/** Between the tabs of the app, which may show the same unsent messages: the ids of deleted ones, or the lock of the window that tells. */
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
  const written = signal(false);
  /** In their order. The draft of a place is one of them. */
  const messages = signal<readonly Waiting[]>([]);
  /** What a field holds beside its draft. */
  const fields = signal<ByPlace<Pick<ComposerDraft, "reading" | "goesTo">>>({});
  const draftAt = (key: string) => messages().find((message) => message.state === "draft" && message.place === key);
  const drafts = computed((): ByPlace<ComposerDraft> => Object.fromEntries([...Object.keys(fields()), ...messages().flatMap((message) => message.state === "draft" ? message.place : [])]
    .map((key) => [key, { ...contentOf(draftAt(key) ?? NO_DRAFT), reading: fields()[key]?.reading ?? [], goesTo: fields()[key]?.goesTo }])));
  const find = (id: string) => messages().find((message) => message.id === id);
  /** The queued messages that went out, or are about to, without a word of the user. */
  const alone = new Set<string>();

  const conversationOf = (id: string) => state().conversations.find((conversation) => conversation.id === id);
  // Chats not written in share one draft, as only one of them is kept.
  const place = (chat = state().selectedId) => {
    const conversation = conversationOf(chat);
    return conversation?.messages.length || conversation?.body || conversation?.temporary ? chat : NEW;
  };
  const isIn = (chat: string | undefined, id: string) => Boolean(chat && conversationOf(chat)?.messages.some((message) => message.id === id));
  /** The messages that wait in a place. One that another window sent is none of them. */
  const queueAt = (key: string) => messages().filter((message) => message.state === "waiting" && message.place === key && !isIn(message.chat, message.id));

  // What this device keeps.

  /** Whether this device keeps what is written here. Unset until that is known. */
  const lasting = signal<boolean | undefined>(undefined);
  /** Set when what was kept before cannot be read any more, and only deleting it lets anything be kept. */
  const startOver = signal<(() => Promise<ChatStorage>) | undefined>(undefined);
  /** This window. */
  const own: string = crypto.randomUUID();
  let records: ReturnType<typeof createRecords> | undefined;
  /** What has changed here since it was written. */
  const dirty = new Set<string>();
  /** What was taken in from the device or changed here. Reading the device again brings nothing of it back. */
  const seen = new Set<string>();
  /** The messages whose lock this window holds. */
  const holding = new Set<string>();
  /** What ends the locks that are held until a record is written. */
  const held = new Map<string, (() => void)[]>();
  const until = (id: string) => new Promise<void>((resolve) => { held.set(id, [...held.get(id) ?? [], resolve]); });
  const free = (id: string) => { held.get(id)?.forEach((resolve) => resolve()); held.delete(id); };
  /** Messages from before, of which nobody has asked the chat yet whether it has them, each with its chat. */
  const unsure = new Map<string, string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pause = AGAIN;
  const later = (wait: number) => { if (!lifetime.aborted) timer ??= setTimeout(() => { timer = undefined; void flush(); }, wait); };
  const touch = (id: string) => { seen.add(id); dirty.add(id); later(PAUSE); };

  const toStore = (id: string): Unsent | undefined => {
    const message = find(id);
    if (!message || conversationOf(message.chat ?? message.place)?.temporary) return undefined;
    const { mine: _mine, missing: _missing, offered: _offered, back: _back, suggested: _suggested, ...stored } = message;
    return stored;
  };
  const notKept = () => {
    if (lasting() !== false && !lifetime.aborted) onUnkept?.();
    lasting.set(false);
    later(pause = Math.min(pause * 2, 60_000));
  };
  const save = async (id: string) => {
    if (ended) return;
    const next = untracked(() => toStore(id));
    dirty.delete(id);
    try {
      const found = await records!.save(id, next, holding.has(id));
      if (found) untracked(() => settle(id, next, found));
    } catch (error) {
      dirty.add(id);
      notKept();
      throw error;
    }
    if (!dirty.has(id) && !untracked(() => find(id)?.mine)) for (const one of [id, ...next?.replaces?.map((taken) => taken.id) ?? []]) free(one);
  };
  /** One after the other, so that the last wording is the last one written. */
  let writes = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>) => {
    const done = writes.then(work);
    writes = done.then(() => {}, () => {});
    return done;
  };
  /** Other windows may go on with what was here, so nothing is written any more. */
  let ended = false;
  const flush = async () => {
    await kept;
    if (ended) return;
    clearTimeout(timer);
    timer = undefined;
    if (records) await inTurn(async () => {
      if (!whole) await read().catch(notKept);
      // One may be taken into another meanwhile. Then only that one's own write may remove it.
      for (const id of [...dirty]) if (dirty.has(id)) await save(id).catch(() => {});
      if (!whole || dirty.size) return;
      pause = AGAIN;
      lasting.set(true);
    });
  };

  const add = (message: Waiting) => messages.update((all) => [...all.filter(({ id }) => id !== message.id), message].sort((a, b) => a.order - b.order));
  const change = (id: string, update: (message: Waiting) => Waiting) => { const message = find(id); if (message) { add(update(message)); touch(id); } };
  const drop = (concerns: (message: Waiting) => boolean) => {
    const gone = messages().filter(concerns);
    if (!gone.length) return;
    messages.update((all) => all.filter((message) => !gone.includes(message)));
    for (const { id } of gone) touch(id);
  };
  /** A message as another window has it now. */
  const see = (message: Unsent) => {
    records!.take(message);
    add(message);
    if (message.state !== "sending") return;
    unsure.set(message.id, message.chat!);
    void look(message.id).catch(() => {});
  };
  /** The words as a message of their own. */
  const apart = (message: Waiting): Waiting => ({ ...message, ...forked(), mine: undefined, missing: undefined, offered: undefined, back: undefined });
  /** Another window was first: its message stays, and what was written here is one of its own, which waits for the user. */
  const settle = (id: string, next: Unsent | undefined, { now, fork }: { now?: Unsent; fork?: Unsent }) => batch(() => {
    const ours = find(id);
    // Nobody asked here for the other words to go.
    disallow([{ id }]);
    messages.update((all) => all.filter((message) => message.id !== id));
    // It may have changed once more meanwhile.
    const changed = dirty.delete(id) && ours && next && !sameWords(ours, next) ? { ...apart(ours), ...fork && { id: fork.id } } : undefined;
    // What is not here any more was removed meanwhile, or is here as another message.
    if (ours && (changed ?? fork)) add((changed ?? fork)!);
    if (changed ?? (!ours && fork)) touch((changed ?? fork)!.id);
    if (now) see(now);
  });

  const fieldAt = (key: string) => drafts()[key] ?? NO_DRAFT;
  const isEmpty = ({ text, attachments }: Pick<ComposerDraft, "text" | "attachments">) => !text.trim() && !attachments.length;
  const changeDraft = (key: string, update: (draft: ComposerDraft) => ComposerDraft, taken: readonly Taken[] = []) => batch(() => {
    const before = fieldAt(key);
    const { reading, goesTo, ...next } = update(before);
    const draft = draftAt(key);
    fields.update((all) => ({ ...all, [key]: { reading, goesTo } }));
    if (before.text === next.text && before.attachments === next.attachments && before.research === next.research) return;
    // The old wording may have been sent under its id.
    const again = draft && unsure.has(draft.id) ? draft : undefined;
    if (again) { messages.update((all) => all.filter((message) => message !== again)); dirty.delete(again.id); }
    const id = draft && !again ? draft.id : crypto.randomUUID();
    add({ id, state: "draft", place: key, chat: key === NEW ? state().selectedId : key, order: Date.now(), window: own, ...contentOf(next), replaces: [...again ? [takenOf(again)] : [], ...taken, ...draft?.replaces ?? []] });
    touch(id);
  });
  /** Puts a message before what is in the field. */
  const intoField = (message: Unsent) => {
    messages.update((all) => all.filter(({ id }) => id !== message.id));
    dirty.delete(message.id);
    changeDraft(message.place, (draft) => ({ ...draft, ...joinDrafts(message, draft), goesTo: undefined }), [takenOf(message), ...message.replaces ?? []]);
  };

  let whole = false;
  /** Set once the chats can be asked. */
  let asks = false;
  /** What was read from the device may have arrived. */
  const askOf = ({ id, chat, replaces = [] }: Unsent) => {
    const all = [{ id, chat }, ...replaces];
    for (const one of all) unsure.set(one.id, one.chat ?? "");
    // What it took in may still be offered here.
    if (replaces.length) messages.update((all) => all.filter((message) => !replaces.some((taken) => taken.id === message.id)));
    // Once it is here.
    if (asks) queueMicrotask(() => { for (const one of all) void look(one.id).catch(() => {}); });
  };
  /** Goes on with the drafts of a window that is closed: in the field, before what was typed there since this window opened, or as messages that wait for the user once that is `taken`. */
  const takeOver = (found: readonly Unsent[], taken: (key: string) => boolean) => batch(() => found.map((item) => {
    const { place: key } = item;
    seen.add(item.id);
    records!.take(item, true);
    askOf(item);
    // The page of a new chat is for another chat now. Under its old id it is looked for in the one before.
    const message: Waiting = key === NEW && item.chat !== state().selectedId ? { ...item, id: crypto.randomUUID(), chat: state().selectedId, replaces: [takenOf(item), ...item.replaces ?? []] } : item;
    if (taken(key)) add({ ...message, state: "waiting", held: true, window: undefined, model: "" });
    else if (!isEmpty(fieldAt(key))) {
      intoField(message);
      return draftAt(key)!.id;
    } else {
      messages.update((all) => all.filter((other) => other !== draftAt(key)));
      add({ ...message, window: own });
    }
    touch(message.id);
    return message.id;
  }));
  const lockOfWindow = (window: string) => `window/${window}`;
  const isTheirs = (message: Unsent) => message.state === "draft" && message.window !== own && !seen.has(message.id);
  /** Holds the lock of a window until what it left is written as this one's. */
  const takeFrom = async (window: string, taken: (key: string) => boolean, done = () => {}) => {
    // It may have been changed, sent or taken over since.
    const left = (await records!.load()).messages.filter((message) => isTheirs(message) && message.window === window).reverse();
    const ids = untracked(() => takeOver(left, taken));
    done();
    await Promise.all(ids.map(until));
  };
  /** The windows whose end is waited for. */
  const watched = new Set<string>();
  const watch = (window: string) => {
    if (watched.has(window)) return;
    watched.add(window);
    void records?.alone(lockOfWindow(window), async () => { if (!lifetime.aborted) await takeFrom(window, (key) => !isEmpty(fieldAt(key))); })
      .catch(() => { watched.delete(window); whole = false; later(AGAIN); });
  };
  /** Each window that opens is told to the others, and they answer: so all wait for each other's end, whoever writes first. */
  const meet = (window: string) => {
    if (watched.has(window)) return;
    watch(window);
    tellOfThis();
  };
  const tellOfThis = () => { if (!lifetime.aborted) tabs?.tell([lockOfWindow(own)]); };
  const read = async () => {
    const { messages: found, whole: all } = await records!.load();
    untracked(() => batch(() => {
      for (const message of found) {
        if (message.state === "draft" || seen.has(message.id)) continue;
        seen.add(message.id);
        records!.take(message);
        askOf(message);
        add(message);
      }
    }));
    const filled = new Set<string>();
    // The newest first.
    for (const window of new Set(found.filter(isTheirs).reverse().map((message) => message.window!))) {
      let isFree = false;
      await new Promise<void>((resolve, reject) => {
        records!.alone(lockOfWindow(window), () => { isFree = true; return takeFrom(window, (key) => filled.size === filled.add(key).size, resolve); }, true).then(resolve, reject);
      });
      if (!isFree) watch(window);
    }
    whole = all;
    if (!whole) throw new Error("Not all could be read.");
  };
  let close = () => {};
  const closed = new Promise<void>((resolve) => { close = resolve; });
  const recordsIn = async (opened: ChatStorage | undefined) => {
    lasting.set(Boolean(opened));
    if (!opened) return;
    const made = createRecords(opened, own);
    await new Promise<void>((resolve, reject) => { made.alone(lockOfWindow(own), () => { resolve(); return closed; }).catch(reject); });
    records = made;
    tellOfThis();
    await read().catch(notKept);
  };
  let kept = device.then(recordsIn, (error: unknown) => {
    if (error instanceof KeyLost) startOver.set(error.startOver);
    return recordsIn(undefined);
  }).catch(() => recordsIn(undefined));
  lifetime.addEventListener("abort", () => void flush().then(flush).then(() => inTurn(async () => { ended = true; })).finally(() => { close(); [...held.keys()].forEach(free); }), { once: true });

  // What goes, and when.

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
  const allow = ({ id }: Waiting, chat: string) => due.update((all) => new Map(all).set(id, chat));
  const disallow = (those: readonly { id: string }[]) => {
    if (those.some(({ id }) => due().has(id))) due.update((all) => new Map([...all].filter(([id]) => !those.some((message) => message.id === id))));
  };
  /** When a message was last sent before the proof, by `performance.now()`. */
  let asked = 0;
  const failed = () => state().channel.state === "failed";
  /** A message without a model was sent before the models were known, and goes to the one shown by then. */
  const readable = (chat: string, { model, attachments }: Waiting) => Boolean(model) || takes(chat, attachments);
  const lastReply = (chat: string) => {
    const conversation = conversationOf(chat);
    const last = conversation && activePath(conversation).at(-1);
    return last?.role === "assistant" ? last : undefined;
  };
  /** The service still works on a reply whose text is complete, and takes one run for each chat. */
  const isOpen = (reply: AssistantMessage | undefined) => Boolean(reply && reply.run.state !== "over" && reply.status !== "error");
  /** The model that this message can go to now, if it can. */
  const mayGo = (message: Waiting) => {
    const chat = due().get(message.id);
    const conversation = chat === undefined ? undefined : conversationOf(chat);
    // The engine takes none for these, nor while a reply is written.
    if (!chat || !conversation || !open() || editing() === message.id || conversation.body || conversation.behind || conversation.binnedUntil || isOpen(lastReply(chat))) return undefined;
    if ((message.place === NEW && place(chat) !== NEW) || isIn(chat, message.id)) return undefined;
    return message.model || modelFor(chat);
  };
  // Only in the chat that it names a draft is looked for after a restart.
  effect(() => {
    const chat = state().selectedId;
    const draft = place(chat) === NEW ? draftAt(NEW) : undefined;
    if (draft && draft.chat !== chat) untracked(() => change(draft.id, (one) => ({ ...one, chat })));
  });
  const isGoing = (key: string) => messages().some((message) => message.place === key && leaving().has(message.id));
  /** It does not go now. `waits`: it does as soon as it can. One that another window is sending is that one's. */
  const stay = (id: string, waits = false) => {
    if (!waits) disallow([{ id }]);
    if (!find(id)?.mine) return;
    change(id, ({ mine: _, ...message }) => message.edits ? { ...message, offered: true, back: true } : { ...message, state: "waiting" });
  };
  /**
   * Notes on this device that the message is on its way, and only then lets it `go`: so one that has gone does not come
   * back. Its lock is held until its chat has it, so no other window sends it or offers it again.
   */
  const leave = async (id: string, go: () => void) => {
    let over = false;
    let limit: ReturnType<typeof setTimeout> | undefined;
    const end = (next: () => void = () => {}) => {
      if (over) return;
      over = true;
      clearTimeout(limit);
      untracked(() => batch(() => { leaving.update((all) => new Set([...all].filter((other) => other !== id))); next(); }));
    };
    const start = () => { if (!lifetime.aborted) end(go); };
    leaving.update((all) => new Set(all).add(id));
    try {
      for (const one of [id, ...find(id)?.replaces?.map((taken) => taken.id) ?? []]) if (unsure.has(one)) await look(one);
      // If nobody else can have it, and nothing else would come back, it does not wait for a device that does not answer.
      const must = Boolean(records && (!records.owns(id) || find(id)?.replaces?.some((taken) => records!.has(taken.id))));
      if (!must) limit = setTimeout(start, NOTED_WITHIN);
      await kept;
      if (!records) return start();
      // What could not be written the last time may still hold the lock.
      if (must) await flush();
      await records.alone(lockOf(id), async () => {
        const message = find(id);
        // While it waited for the lock the user may have taken it back, or another window sent it.
        if (!message || lifetime.aborted || (!message.mine && !mayGo(message))) return;
        holding.add(id);
        const done = until(id);
        try {
          const { attachments } = await records!.fill(message);
          // One that is gone: it does not go without it, unless another window sent it and took it along. The chat has those of an edit.
          if (!message.edits && attachments.some(lacksData)) { touch(id); throw new Error("A picture is gone."); }
          change(id, (now) => ({ ...now, attachments, state: "sending", mine: true, chat: now.edits ? now.chat : due().get(id) ?? now.chat }));
          // Another window may have changed or sent it. Then it is not here any more.
          await inTurn(() => save(id)).catch((error) => { if (must) throw error; });
          start();
        } catch {
          // Its picture cannot be read, or another window could send it too.
          end(() => stay(id));
        }
        if (find(id)?.mine || dirty.has(id)) await done;
        holding.delete(id);
      });
    } catch {
      end(() => stay(id));
    }
    end();
  };
  /** Sends a message that was noted, if it still can go. */
  const send = (id: string, queued: boolean) => {
    const message = find(id);
    if (!message?.mine) return;
    const { place: key, suggested } = message;
    const chat = due().get(id);
    const model = mayGo(message);
    // Without a connection it waits for that.
    if (!chat || !model || !engine.send({ id, ...contentOf(message), suggested }, model, chat)) return stay(id, Boolean(chat && !model));
    const rest = queueAt(key);
    disallow([message]);
    if (conversationOf(chat)?.temporary) messages.update((all) => all.filter((other) => other.id !== id));
    if (rest.length) running.add(chat);
    if (key === chat) return;
    // What else was written on the page of the new chat goes on in it.
    for (const other of rest) if (queued || due().get(other.id) === chat) change(other.id, (one) => ({ ...one, place: chat, chat }));
    const draft = draftAt(key);
    if (draft) change(draft.id, (one) => ({ ...one, place: chat, chat }));
    fields.update(({ [key]: field = NO_DRAFT, ...others }) => ({ ...others, [chat]: field }));
  };
  const order = (before?: number, after?: number) => after === undefined ? Math.max(Date.now(), (before ?? 0) + 1) : before === undefined ? after - 1 : (before + after) / 2;
  const sendNow = (message: Waiting, chat: string) => {
    allow(message, chat);
    if (isEmpty(message) || !mayGo(message)) { disallow([message]); return false; }
    add({ ...message, state: "sending", mine: true });
    if (conversationOf(chat)!.temporary) send(message.id, false);
    else void leave(message.id, () => send(message.id, false));
    return true;
  };
  /** The draft as a message, which takes its record along. */
  const fromDraft = (key: string, chat: string, model: string, at = order(queueAt(key).at(-1)?.order)): Waiting =>
    ({ id: crypto.randomUUID(), ...draftAt(key), ...contentOf(fieldAt(key)), state: "waiting", place: key, chat, order: at, model, window: undefined });
  const enqueue = (message: Waiting) => { add(message); touch(message.id); emptyField(message.place); };
  const emptyField = (key: string) => fields.update(({ [key]: _, ...others }) => others);
  effect(() => {
    if (lifetime.aborted) return;
    for (const key of new Set(messages().filter((message) => message.state === "waiting").map((message) => message.place))) {
      const queue = queueAt(key);
      const [first] = queue;
      if (!first) continue;
      const reply = lastReply(key);
      if (isOpen(reply)) {
        running.add(key);
        untracked(() => disallow(queue));
        continue;
      }
      if (reply && running.delete(key) && (!first.held || hurried.has(key))) {
        const isWhole = reply.status === "done" && !reply.truncated;
        const wanted = hurried.delete(key);
        if (isWhole && !wanted) alone.add(first.id);
        if (wanted || isWhole) untracked(() => allow(first, key));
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
      // One after the other, also while the one before is being noted.
      if (!isGoing(key) && mayGo(next)) untracked(() => void leave(next.id, () => send(next.id, true)));
    }
  });
  effect(() => {
    if (!failed()) return;
    const waits = Object.values(drafts()).some(({ goesTo }) => goesTo);
    if (due().size) untracked(() => due.set(new Map()));
    if (waits) untracked(() => {
      fields.update((all) => Object.fromEntries(Object.entries(all).map(([key, { reading }]) => [key, { reading }])));
      onHeld();
    });
  });

  // What has arrived, and what is gone.

  /** The chat has this message, so nothing here may offer it again. Words that were written since are not what arrived. */
  const arrived = (id: string, isWritten = false): void => batch(() => {
    unsure.delete(id);
    const message = find(id);
    const isOther = message && !(message.mine && !leaving().has(id)) && records?.isChanged(message);
    // What is being written now may take them to a message of their own already.
    if (isOther && !isWritten) return void inTurn(async () => untracked(() => arrived(id, true)));
    drop((one) => one === message);
    if (isOther) {
      const kept = apart(message);
      add(kept);
      touch(kept.id);
    }
    for (const message of messages()) {
      const taken = message.state !== "sending" || leaving().has(message.id) ? message.replaces?.find((one) => one.id === id) : undefined;
      if (!taken) continue;
      touch(id);
      const rest = { ...withoutTaken(message, taken), replaces: message.replaces!.filter((one) => one !== taken) };
      if (isEmpty(rest)) drop((other) => other.id === message.id);
      else change(message.id, () => rest);
    }
    // Another window may wait for its lock.
    void flush();
  });
  /** That chat is none, as its first message never arrived. What was written behind it goes back to the page of a new one. */
  const bringBehind = (chat: string) => batch(() => {
    for (const message of messages()) {
      if (message.place !== chat || message.mine) continue;
      if (message.state === "sending") { change(message.id, (one) => ({ ...one, place: NEW })); continue; }
      const fits = message.state === "draft" && isEmpty(fieldAt(NEW));
      change(message.id, (one) => ({ ...one, place: NEW, ...!fits && { state: "waiting", held: true, window: undefined, model: one.model ?? "" } }));
    }
  });
  /** Asks whether a message from before has arrived. Rejects when nobody can say. */
  const look = async (id: string, mine = false) => {
    const chat = unsure.get(id);
    const isOver = () => lifetime.aborted || unsure.get(id) !== chat;
    const settled = () => {
      unsure.delete(id);
      // Nobody needs to ask for what was taken in again, once it is gone from the device.
      for (const message of messages()) if (message.replaces?.some((taken) => taken.id === id)) void inTurn(async () => {
        if (ended || dirty.has(message.id) || leaving().has(message.id) || find(message.id) !== message) return;
        await records?.save(id, undefined, true);
        messages.update((all) => all.map((one) => one === message ? { ...one, replaces: one.replaces!.filter((taken) => taken.id !== id) } : one));
      }).catch(() => {});
    };
    if (chat === undefined) return;
    // Another tab may still be sending it. Until that ends, it is not offered here to be sent again.
    if (!mine && find(id)?.state === "sending") await records?.alone(lockOf(id), async () => {});
    if (isOver()) return;
    const before = find(id);
    // What this window is sending it compares as it writes.
    if (before && before.state !== "draft" && !before.mine && records) {
      const now = await inTurn(async () => dirty.has(id) ? before : records!.read(id));
      if (isOver()) return;
      if (now?.state !== before.state) {
        const filled = now && await records.fill(now).catch(() => now);
        if (isOver()) return;
        // What was changed here meanwhile is compared as it is written.
        if (find(id) === before) {
          unsure.delete(id);
          return settle(id, undefined, { now: filled });
        }
      }
    }
    if (!chat) return settled();
    const edits = before?.edits;
    const here = (await storage.records([chat], undefined, true)).filter((item) => item.chat === chat);
    if (isOver()) return;
    if (here.some((item) => item.id === id)) return arrived(id);
    // An offline edit can already be shown at its original. It still needs a receipt.
    const shown = edits && here.find((item) => item.id === edits);
    if (shown && !before?.mine && !decodeMessage(shown.data).erased) messages.update((all) => all.map((item) => item.id === id ? { ...item, offered: true } : item));
    const stored = await storage.record(chat, id);
    if (stored && (stored.chat !== chat || stored.id !== id)) throw new Error("Another record came.");
    const original = !stored && edits ? await storage.record(chat, edits) : undefined;
    if (original && (original.chat !== chat || original.id !== edits)) throw new Error("Another record came.");
    // An absent first chat may never have been created. Only a deletion is evidence it existed.
    const isFirst = before?.place !== chat && !conversationOf(chat);
    const deleted = !stored && isFirst && before?.state !== "waiting" && (await storage.removed?.())?.chats.some((item) => item.chat === chat);
    if (isOver()) return;
    if (stored || deleted || (original && decodeMessage(original.data).erased)) return arrived(id);
    const message = find(id);
    if (message?.state !== "sending" || message.mine) return settled();
    messages.update((all) => all.map((item) => item.id !== id ? item : original ? { ...item, offered: true, back: true } : { ...item, offered: undefined, missing: true }));
    if (isFirst && !edits && (!storage.gone || (await storage.gone([chat])).includes(chat)) && !isOver()) bringBehind(chat);
  };
  const lookAtAll = () => { for (const id of unsure.keys()) void look(id).catch(() => {}); };
  let connected = false;
  effect(() => {
    const now = open();
    if (now && !connected && !lifetime.aborted) untracked(lookAtAll);
    connected = now;
  });

  /** The chat of a draft on the page of a new one is not there yet, so only one on its way is gone with it. */
  const isFor = (keys: readonly string[]) => ({ place: key, state: is, chat }: Unsent) => keys.includes(key) || (is === "sending" && keys.includes(chat!));
  const forget = (keys: readonly string[]) => batch(() => {
    drop(isFor(keys));
    for (const key of keys) fields()[key]?.reading.forEach(({ cancel }) => cancel());
    fields.update((all) => Object.fromEntries(Object.entries(all).filter(([key]) => !keys.includes(key))));
    onForget?.(keys);
  });
  /** Takes off this device what `isGone` names, also what another window wrote since this one opened. */
  const removeAll = async (isGone: (item: Unsent) => boolean) => {
    await flush();
    if (records) await inTurn(() => records!.removeAll(isGone));
  };
  /** Takes messages that the user deleted off this device, with all that came back of them. */
  const erase = (ids: readonly string[]) => untracked(async () => {
    const isGone = ({ id, edits, state: is }: Unsent) => is === "sending" && (ids.includes(id) || Boolean(edits && ids.includes(edits)));
    drop(isGone);
    await removeAll(isGone);
  });

  /** Chats that are gone from the list. */
  const away = signal<ReadonlySet<string>>(new Set());
  const isAway = (key: string) => away().has(key) && !conversationOf(key);
  /** These chats are gone. What was written for them stays on this device as long as they can be brought back, and nothing of it goes by itself. `then`: what is done once they cannot. */
  const leaveWaiting = (keys: readonly string[], then: (gone: readonly string[]) => void = forget) => untracked(async () => {
    if (!storage.gone) return then(keys);
    away.update((all) => new Set([...all, ...keys]));
    for (const key of keys) {
      running.delete(key);
      hurried.delete(key);
      disallow(queueAt(key));
      fields.update((all) => all[key]?.goesTo ? { ...all, [key]: { reading: all[key].reading } } : all);
    }
    // Without an answer the next start asks again.
    await storage.gone(keys).then((gone) => { if (gone.length && !lifetime.aborted) then(gone); }, () => {});
  });

  /** Takes what was written for these chats, or for all, off this device for good. */
  const clear = (chats?: readonly string[]) => untracked(async () => {
    await kept;
    forget(chats ?? [...Object.keys(fields()), ...messages().map((message) => message.place)]);
    await removeAll(chats ? isFor(chats) : () => true);
    if (!chats) onForget?.();
  });

  void kept.then(async () => {
    if (!records || lifetime.aborted) return;
    engine.reconnect();
    asks = true;
    lookAtAll();
    const keys = new Set(messages().map((message) => message.place));
    await loaded;
    const { conversations, history } = engine.state();
    // Of a chat whose first message may not have arrived nobody can say yet whether it is gone.
    const missing = [...keys].filter((key) => key !== NEW && !conversations.some(({ id }) => id === key) && !messages().some((message) => message.state === "sending" && message.place === NEW && message.chat === key));
    if (!missing.length || history.state !== "ready" || history.unreadable) return;
    // Nobody deleted them here, and no list tells a chat that never came to be from one that was deleted long ago. So the words stay.
    await leaveWaiting(missing, (gone) => gone.forEach(bringBehind));
  }).catch(() => {});

  tabs?.hear((news) => {
    const [, window] = news[0]?.split(lockOfWindow("")) ?? [];
    if (window) void kept.then(() => meet(window));
    else void erase(news).catch(() => {});
  }, lifetime);

  const queue = () => queueAt(place());
  // A first send whose chat never came into existence stays separate on the new chat page.
  const pending = computed(() => messages().filter((message) => message.state === "sending" && !message.mine && !message.back && (message.chat === state().selectedId || (
    place() === NEW && message.place === NEW && state().history.state === "ready" && !conversationOf(message.chat!)
  ))));
  /** The edits that did not arrive, by the message they are to change. They wait for the user in the place of that message. */
  const returned = computed((): Readonly<Record<string, Waiting>> => Object.fromEntries(messages().flatMap((message) => message.offered && message.edits ? [[message.edits, message]] : [])));
  return {
    lasting, startOver,
    /** Deletes what this device cannot read any more, and keeps all that is written from now on. */
    async keepAgain() {
      kept = recordsIn(await startOver()!());
      startOver.set(undefined);
      for (const { id } of messages()) touch(id);
      await kept;
    },
    /** Whether both chats have the same draft. */
    together: (chat: string, other: string) => place(chat) === place(other),
    // For the open chat unless another is named, here and below.
    draft: (chat?: string) => fieldAt(place(chat)),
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
    holdBack: (chat: string) => fields.update((all) => Object.fromEntries(Object.entries(all).map(([key, field]) => [key, field.goesTo === chat ? { reading: field.reading } : field]))),
    /** Whether a message waits for this file. */
    waitsFor: (id: string) => Object.values(drafts()).some(({ goesTo, reading }) => goesTo && reading.some((item) => item.id === id)),
    /** The chats whose draft waits no longer: its files are read, or the user left the new chat that it was written in, which ends that chat. */
    whole: () => Object.entries(drafts()).flatMap(([key, { goesTo, reading }]) => goesTo && (!reading.length || (key === NEW && !conversationOf(goesTo))) ? [goesTo] : []),
    /** Whether anything here has not reached a chat yet, but for what waits for a chat that is gone. */
    any: () => messages().some((message) => !isAway(message.place) && !isEmpty(message)),
    /** Whether this queued message went out at the end of a reply, and not because the user said so then. */
    wentAlone: (id: string) => alone.has(id),
    /** Whether a message waits for the reply of a chat. */
    waiting: (chat: string) => queueAt(chat).length > 0,
    /** Whether something was written since the app opened. */
    written,
    /** Changes the draft a file is being read for, whichever chat is open by then. A file taken off it changes nothing. Returns whether it is still there. */
    writeReading(id: string, update: (draft: ComposerDraft) => ComposerDraft): boolean {
      const key = Object.keys(drafts()).find((key) => drafts()[key]!.reading.some((reading) => reading.id === id));
      if (key !== undefined) changeDraft(key, update);
      return key !== undefined;
    },
    /** Sends the draft and empties the field. */
    sendDraft: (model: string, chat = state().selectedId) => batch(() => {
      const key = place(chat);
      if (!sendNow(fromDraft(key, chat, model), chat)) return false;
      emptyField(key);
      return true;
    }),
    /** Sends a message beside the draft, which stays. */
    sendTo: (chat: string, text: string, model: string, key = NEW, suggested?: true) =>
      batch(() => sendNow({ id: crypto.randomUUID(), state: "waiting", place: key, chat, order: order(), model, text, attachments: [], suggested }, chat)),
    /** What is being sent to a chat and is not in it yet: shown there at once. */
    departing: (chat: string): readonly UserMessage[] => messages().flatMap(({ id, text, attachments, mine, edits, chat: to, order }) => mine && !edits && to === chat && !isIn(chat, id)
      ? [{ role: "user", id, parentId: null, createdAt: order, parts: draftParts({ text, attachments }) }] : []),
    returned,
    /** Notes an edit on this device, and only then sends it. */
    async edit(messageId: string, text: string, model: string) {
      const chat = state().selectedId;
      const original = conversationOf(chat)?.messages.find(({ id }) => id === messageId);
      if (!original) return;
      if (conversationOf(chat)!.temporary) return void engine.edit(messageId, { text }, model, chat);
      const before = find(messageId);
      // One that never arrived has no place to come back to: the new wording takes it over.
      const edits = before ? before.edits : messageId;
      // One that came back goes under its own id, so only one window can send it. Any other edit of the message stays.
      const back = edits === undefined ? undefined : returned()[edits];
      const old = messages().filter((message) => message === before || message === back);
      const id = back?.id ?? crypto.randomUUID();
      messages.update((all) => all.filter((message) => !old.includes(message)));
      for (const message of old) dirty.delete(message.id);
      add({ id, state: "sending", mine: true, place: before?.place ?? chat, chat, order: order(), window: own, text, attachments: attachmentsOf(original), edits, replaces: old.flatMap((message) => [...message === back ? [] : [takenOf(message)], ...message.replaces ?? []]) });
      await new Promise<void>((resolve) => {
        void leave(id, () => {
          if (find(id)?.mine && !engine.edit(messageId, { id, text }, model, chat)) stay(id);
          resolve();
        }).then(resolve);
      });
    },
    /** The user gave up an edit that had come back. */
    endEdit: (messageId: string) => drop((message) => message === returned()[messageId]),
    async erase(ids: readonly string[]) {
      await erase(ids);
      tabs?.tell(ids);
    },
    noteStored: (messageId: string) => { if (find(messageId) || unsure.has(messageId)) arrived(messageId); },
    leave: leaveWaiting, forget, clear, flush, pending,
    async takeBack(id: string) {
      const message = pending().find((item) => item.id === id && item.missing);
      const key = place();
      if (!message) return;
      const mark = (missing?: true) => messages.update((all) => all.map((item) => item.id === id ? { ...item, missing } : item));
      mark();
      // It may have arrived since.
      const take = async () => {
        // Without an answer it is as it was.
        if (!await look(id, true).then(() => true, () => false)) return mark(true);
        const still = pending().find((item) => item.id === id && item.missing);
        if (!still || key !== place()) return;
        batch(() => intoField({ ...still, place: key }));
        // Until the device has it there, no other window takes it too.
        const saved = until(draftAt(key)!.id);
        void flush();
        taken();
        if (records) await saved;
      };
      let taken = () => {};
      await new Promise<void>((resolve, reject) => {
        taken = resolve;
        (records ? records.alone(lockOf(id), take) : take()).then(resolve, reject);
      }).catch(() => mark(true));
    },

    /** Whether the chat takes no message yet, so the next one waits. */
    writing: (chat?: string) => isOpen(lastReply(place(chat))),
    /** Whether a message to the chat is being noted, and goes in a moment. */
    going: (chat?: string) => isGoing(place(chat)),
    /** The messages that wait for the reply of the open chat. */
    queue, editing,
    /** Why they do not go on by themselves, if they do not. */
    hold: (): Hold | undefined => {
      const chat = place();
      const reply = lastReply(chat);
      const [next] = queue();
      if (!next || queue().some(({ id }) => due().has(id)) || isOpen(reply)) return undefined;
      if (failed()) return "unverified";
      if (next.attachments.some(lacksData)) return "picture";
      if (!readable(state().selectedId, next)) return "images";
      // The reply they waited for was deleted.
      if (!reply) return "closed";
      return reply.status === "stopped" ? "stopped" : reply.status === "done" && !reply.truncated ? "closed" : "failed";
    },
    /** Puts the draft at the end of the queue. */
    enqueueDraft: (model: string, chat = state().selectedId) => batch(() => {
      const key = place(chat);
      if (isEmpty(fieldAt(key))) return false;
      // Written after Stop, it does not wait for the user again.
      if (!queueAt(key).length) lastReply(key)?.run.state === "cancelling" ? hurried.add(key) : hurried.delete(key);
      const message = fromDraft(key, chat, model);
      enqueue(message);
      return true;
    }),
    /** Keeps the draft on this device until the connection is proven, the models are known and those sent before it have gone. Then it goes by itself, before those that were held. */
    sendWhenProven: (chat = state().selectedId) => batch(() => {
      const key = place(chat);
      if (isEmpty(fieldAt(key))) return false;
      const all = queueAt(key);
      const at = all.findLastIndex(({ id }) => due().has(id)) + 1;
      const message = fromDraft(key, chat, "", order(all[at - 1]?.order, all[at]?.order));
      enqueue(message);
      asked = performance.now();
      allow(message, chat);
      return true;
    }),
    /** For how many milliseconds the message sent last has waited for the proof. */
    waited: () => performance.now() - asked,
    changeQueued: (id: string, text: string) => batch(() => {
      // Nobody asked for the new words to go.
      if (leaving().has(id)) disallow([{ id }]);
      const message = find(id);
      if (!message || !unsure.has(id)) return change(id, (one) => ({ ...one, text }));
      // The old wording may have been sent under its id. It is removed only if no other window changed it.
      const next = { ...message, id: crypto.randomUUID(), text };
      add(next);
      touch(next.id);
      drop((one) => one === message);
    }),
    removeQueued: (id: string) => drop((message) => message.id === id),
    moveQueued: (id: string, step: number) => {
      const all = queue();
      const from = all.findIndex((message) => message.id === id);
      const rest = all.filter((message) => message.id !== id);
      const to = Math.max(0, from + step);
      if (from >= 0) change(id, (message) => ({ ...message, order: order(rest[to - 1]?.order, rest[to]?.order) }));
    },
    /** Sends one before all others, and stops the reply being written for it. Without an id the first. */
    sendQueued: (id?: string) => batch(() => {
      const chat = place();
      const first = queue()[0];
      if (id && first && first.id !== id) change(id, (message) => ({ ...message, order: first.order - 1 }));
      const [next] = queue();
      if (next) alone.delete(next.id);
      if (!isOpen(lastReply(chat))) return next && allow(next, state().selectedId);
      hurried.add(chat);
      engine.stop();
    }),
  };
}
