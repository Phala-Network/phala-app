// What the user wrote and the service does not have: the draft of each chat, the
// messages on their way, and those that wait: for the reply before them, or for
// the proof of the connection.
import { batch, computed, effect, signal, untracked } from "nsh";
import { createRecords, joinDrafts, lockOf, type Taken, takenOf, type Unsent, withoutTaken } from "./engine/drafts";
import { type ChatEngine, draftParts } from "./engine/engine";
import type { FolderChoice } from "./folder-choice";
import { KeyLost } from "./engine/sealed";
import type { ChatStorage } from "./engine/storage";
import { decodeMessage } from "./engine/stored";
import { activePath, attachmentsOf, shownVersion, textOf } from "./engine/tree";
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
  /** The first question of a chat that the Ask window began. That chat has no page before it is sent. */
  first?: true;
}

/** An edit that did not arrive. `at`: the message in whose place it waits. */
export interface ReturnedEdit { id: string; at: string; text: string }

/** Why the queue of a chat does not go on by itself. `closed`: the app was closed meanwhile. `unverified`: the proof failed. `images`: the model reads none. `folder`: it cannot have the folders it was sent with. */
type Hold = "stopped" | "failed" | "closed" | "unverified" | "images" | "picture" | "folder" | "saving";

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

/** Between the tabs of the app: the ids of messages that were deleted, as another one may have an edit of them, or the lock of the window that tells. */
export interface ErasedNews {
  /** Adds this page to its tab's history and returns the earlier pages. With `keep`, shortens that history. */
  remember?: (id: string, keep?: readonly string[]) => readonly string[];
  tell: (messages: readonly string[]) => void;
  /** Calls back with what another tab tells, until the signal ends it. */
  hear: (notice: (messages: readonly string[]) => void, until: AbortSignal) => void;
}

interface UnsentOptions {
  engine: Pick<ChatEngine, "send" | "edit" | "stop" | "state" | "reconnect"> & Partial<Pick<ChatEngine, "readAll" | "refresh">>;
  state: () => ChatState;
  /** Whether messages can leave this device now. */
  open: () => boolean;
  /** The model that this chat goes on with, once the service has named its models. */
  modelFor: (chat: string) => string | undefined;
  /** Whether the model and the computer settings are known for a queued request. */
  readyFor?: (model: string) => boolean;
  /** Whether that model can read these. */
  takes: (chat: string, attachments: readonly Attachment[]) => boolean;
  /** Without it no message reads folders. */
  folders?: FolderChoice;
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
  /** Without it there is no other tab. */
  tabs?: ErasedNews;
  signal: AbortSignal;
  /** What was written for these chats, or for all, is gone. */
  onForget?: (chats?: readonly string[]) => void;
}

export function createUnsent({ engine, state, open, modelFor, readyFor, takes, folders, onLeft, onHeld, onUnkept, storage, device, loaded, tabs, signal: lifetime, onForget }: UnsentOptions) {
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
  /** Nobody has sent it, or it waits for the user to do so again. */
  const isUnsent = ({ state: is, held }: Unsent) => is === "draft" || (is === "waiting" && Boolean(held));
  // Chats not written in share one draft, as only one of them is kept.
  const place = (chat = state().selectedId) => {
    const conversation = conversationOf(chat);
    return conversation?.messages.length || conversation?.body || conversation?.temporary ? chat : NEW;
  };
  /** The new chats without the computer whose draft said so and was sent. */
  const turnedOff = signal<ReadonlySet<string>>(new Set());
  /** Whether the computer is off in a chat: for the menu, and for what is sent next. A new chat is not stored yet, so what is written on its page and not sent says it too, whichever window that is from. */
  const isWithoutComputer = (chat = state().selectedId) => conversationOf(chat)?.computer === false
    || (place(chat) === NEW && (messages().some((message) => message.place === NEW && message.computer === false && isUnsent(message)) || turnedOff().has(chat)));
  /** The same as a message notes it, which outlasts the page. */
  const computerIn = (chat?: string) => ({ computer: isWithoutComputer(chat) ? false as const : undefined });
  /** The folders chosen in a place, by id. They are written into a message as it is sent. */
  const foldersAt = (key: string) => !folders ? [] : key === NEW ? folders.still(draftAt(NEW)?.folders ?? []) : folders.attached(key);
  const someOf = (ids: readonly string[]) => ({ folders: ids.length ? ids : undefined });
  /** Whether a message can still have what it was sent with. Unset while that is not known. */
  const given = ({ folders: wanted, model }: Waiting, chat: string) => !folders ? !wanted?.length : wanted?.length ? folders.given(wanted, foldersAt(place(chat)), model || modelFor(chat)) : folders.known(chat, []);
  /** The same for a message that is sent now. It keeps that, whatever is chosen meanwhile. The user may have turned the computer off for all chats, which is not known before the settings are. */
  const computerAsSent = (chat: string) => {
    const { settings, history } = state();
    if (place(chat) === NEW && isWithoutComputer(chat)) turnedOff.update((all) => new Set(all).add(chat));
    return { computer: !isWithoutComputer(chat) && settings.computer !== false && (history.settingsHeard || undefined) };
  };
  /** What a message was sent with, for the engine. */
  const asSent = (message: Unsent) => ({ withComputer: message.computer !== false, ...folders && { folders: message.folders ?? [] } });
  const inChat = (chat: string | undefined, id: string) => chat === undefined ? undefined : conversationOf(chat)?.messages.find((message) => message.id === id);
  /** The messages that wait in a place. */
  const queueAt = (key: string) => messages().filter((message) => message.state === "waiting" && message.place === key);

  // What this device keeps.

  /** Whether this device keeps what is written here. Unset until that is known. */
  const available = signal<boolean | undefined>(undefined);
  // Opening, reading and writing can overlap. A reply ends only its own wait.
  const waitingOnDevice = signal(0);
  const overdue = signal(0);
  const late = computed(() => overdue() > 0);
  const lasting = computed(() => late() || available() === false ? false : waitingOnDevice() ? undefined : available());
  const onDevice = async <T>(work: Promise<T>) => {
    waitingOnDevice.update((n) => n + 1);
    let slow = false;
    const limit = setTimeout(() => {
      if (lifetime.aborted) return;
      slow = true;
      overdue.update((n) => n + 1);
    }, 30_000);
    try { return await work; } finally {
      clearTimeout(limit);
      waitingOnDevice.update((n) => n - 1);
      if (slow) overdue.update((n) => n - 1);
    }
  };
  /** Set when what was kept before cannot be read any more, and only deleting it lets anything be kept. */
  const startOver = signal<(() => Promise<ChatStorage>) | undefined>(undefined);
  /** This window. Every message here is its own: no other one shows, writes or sends it. */
  let own: string = crypto.randomUUID();
  let records: ReturnType<typeof createRecords> | undefined;
  /** What has changed here since it was written. */
  const dirty = new Set<string>();
  /** Called after each write: what waits for some of them. */
  const checks = new Set<() => void>();
  /** Messages from before, of which nobody has asked the chat yet whether it has them, each with its chat. */
  const unsure = new Map<string, string>();
  /** What those from before said when they came here. */
  const cameAs = new Map<string, string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pause = AGAIN;
  const later = (wait: number) => { if (!lifetime.aborted) timer ??= setTimeout(() => { timer = undefined; void flush(); }, wait); };
  const touch = (id: string) => { dirty.add(id); later(PAUSE); };

  const toStore = (id: string): Unsent | undefined => {
    const message = find(id);
    if (!message || conversationOf(message.chat ?? message.place)?.temporary) return undefined;
    const { mine: _mine, missing: _missing, offered: _offered, back: _back, first: _first, ...stored } = message;
    return stored;
  };
  const notKept = () => {
    if (available() !== false && !lifetime.aborted) onUnkept?.();
    available.set(false);
    later(pause = Math.min(pause * 2, 60_000));
  };
  const save = async (id: string) => {
    const next = untracked(() => toStore(id));
    dirty.delete(id);
    try {
      const used = records!;
      if (!await onDevice(used.save(id, next)) && used === records) untracked(beginAnew);
    } catch (error) {
      // One that was taken into another meanwhile is that one's to remove.
      if (!next || find(id)) dirty.add(id);
      notKept();
      throw error;
    }
    // What it took in is off the device. If the chat does not have that either, nobody needs to ask for it again.
    const over = next?.replaces?.filter((taken) => !unsure.has(taken.id)).map((taken) => taken.id);
    if (over?.length) messages.update((all) => all.map((one) => one.id === id ? { ...one, replaces: one.replaces?.filter((taken) => !over.includes(taken.id)) } : one));
    checks.forEach((check) => check());
  };
  /** One after the other, so that the last wording is the last one written. */
  let writes = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>) => {
    const done = writes.then(work);
    writes = done.then(() => {}, () => {});
    return done;
  };
  const flush = async () => {
    await kept;
    clearTimeout(timer);
    timer = undefined;
    if (records) await inTurn(async () => {
      if (!whole && !lifetime.aborted) await read().catch(missed);
      // One may be taken into another meanwhile. Then only that one's own write may remove it.
      for (const id of [...dirty]) if (dirty.has(id)) await save(id).catch(() => {});
      if (!whole || dirty.size) return;
      pause = AGAIN;
      available.set(true);
    });
  };

  // Drafts from different windows can have the same order. Editing one must not move it behind the others.
  const add = (message: Waiting, replaces = message.id) => messages.update((all) => {
    const next = [...all];
    const at = next.findIndex(({ id }) => id === replaces);
    next[at < 0 ? next.length : at] = message;
    return next.sort((a, b) => a.order - b.order);
  });
  const change = (id: string, update: (message: Waiting) => Waiting) => { const message = find(id); if (message) { add(update(message)); touch(id); } };
  const drop = (concerns: (message: Waiting) => boolean) => {
    const gone = messages().filter(concerns);
    if (!gone.length) return;
    messages.update((all) => all.filter((message) => !gone.includes(message)));
    // What it took in goes first, so that a cut between the two brings nothing back.
    for (const { id, replaces = [] } of gone) {
      resuming.delete(id);
      for (const one of [...replaces, { id }]) touch(one.id);
    }
  };
  /** An empty Ask chat has no page of its own. Only the user can send its question from a new chat. */
  const lacksPage = ({ first, place: key }: Waiting) => Boolean(first && place(key) === NEW);
  /** What was on its way or belonged to another message, as one that waits for the user. A draft stays one. */
  const forUser = ({ state: is }: Waiting) => ({ ...is !== "draft" && { state: "waiting" as const, held: true as const }, first: undefined, mine: undefined, missing: undefined, offered: undefined, back: undefined, edits: undefined });
  /** Goes on with a message under another id. The words under an id never change once it may have been sent. */
  const anew = (message: Waiting, more: Partial<Waiting>) => {
    const next = { ...message, ...more, id: crypto.randomUUID(), replaces: [takenOf({ ...message, text: cameAs.get(message.id) ?? message.text }), ...message.replaces ?? []] };
    dirty.delete(message.id);
    add(next, message.id);
    touch(next.id);
    return next;
  };
  /** The lock of this window was freed while the page was away, so others may go on with what it had. It is another window from now on. Only words that were never written stay. */
  const beginAnew = () => batch(() => {
    const { isNew, comingBack } = records!;
    records = undefined;
    close();
    own = crypto.randomUUID();
    const kept = messages().flatMap((message): Waiting[] => {
      if (!toStore(message.id)) return [message];
      if (!isNew(message)) return [];
      const rest = comingBack(message.replaces ?? []).reduce(withoutTaken, message);
      if (isEmpty(rest)) return [];
      const next = { ...rest, ...forUser(message), id: crypto.randomUUID(), replaces: undefined };
      if (message.state !== "sending") return [next];
      // It may have gone already. Its chat is asked for it before it can go again.
      unsure.set(message.id, message.chat ?? "");
      return [{ ...next, ...!sentHere.has(message.id) && lacksPage(message) && { place: NEW }, replaces: [{ ...takenOf(rest), revision: 0 }] }];
    });
    messages.set(kept);
    dirty.clear();
    checks.clear();
    watched.clear();
    resuming.clear();
    elsewhere.set(new Map());
    due.set(new Map());
    for (const { id } of kept) touch(id);
    start();
  });

  const fieldAt = (key: string) => drafts()[key] ?? NO_DRAFT;
  const isEmpty = ({ text, attachments }: Pick<ComposerDraft, "text" | "attachments">) => !text.trim() && !attachments.length;
  const changeDraft = (key: string, update: (draft: ComposerDraft) => ComposerDraft, taken: readonly Taken[] = [], noted: Pick<Unsent, "computer" | "folders"> = { ...computerIn(key === NEW ? undefined : key), ...someOf(foldersAt(key)) }) => batch(() => {
    const before = fieldAt(key);
    const { reading, goesTo, ...next } = update(before);
    const draft = draftAt(key);
    fields.update((all) => ({ ...all, [key]: { reading, goesTo } }));
    if (before.text === next.text && before.attachments === next.attachments && before.research === next.research) return;
    // The old wording may have been sent under its id.
    const again = draft && unsure.has(draft.id) ? draft : undefined;
    if (again) { messages.update((all) => all.filter((message) => message !== again)); dirty.delete(again.id); }
    const id = draft && !again ? draft.id : crypto.randomUUID();
    add({ id, state: "draft", place: key, chat: key === NEW ? state().selectedId : key, order: Date.now(), ...contentOf(next), ...noted, replaces: [...again ? [takenOf(again)] : [], ...taken, ...draft?.replaces ?? []] });
    touch(id);
  });
  /** Puts a message before what is in the field. */
  const intoField = (message: Unsent) => {
    const chosen = foldersAt(message.place);
    const noted = { ...computerIn(message.place === NEW ? undefined : message.place), ...message.computer === false && { computer: message.computer }, ...someOf(chosen.length ? chosen : message.folders ?? []) };
    messages.update((all) => all.filter(({ id }) => id !== message.id));
    dirty.delete(message.id);
    changeDraft(message.place, (draft) => ({ ...draft, ...joinDrafts(message, draft), goesTo: undefined }), [takenOf(message), ...message.replaces ?? []], noted);
  };

  let whole = false;
  /** Set once the chats can be asked. */
  let asks = false;
  // Our page and the earlier pages whose drafts are not yet safe under our lock.
  let previous: readonly string[] = [];
  // Until the first read names the closed pages, a reload still needs to find them.
  const FRESH = "fresh";
  const remember = (pages: readonly string[]) => {
    previous = pages;
    if (!lifetime.aborted) tabs?.remember?.(own, pages);
  };
  const missed = () => { whole = false; notKept(); };
  /** Drafts stay in the field, including when several closed windows wrote in the same chat. */
  const goOnWith = (item: Unsent) => {
    const { id, place: key, chat, replaces = [] } = item;
    touch(id);
    cameAs.set(id, item.text);
    if (item.state === "waiting" && item.queued) resuming.add(id);
    // It may have arrived.
    for (const one of [{ id, chat }, ...replaces]) {
      unsure.set(one.id, one.chat ?? "");
      if (asks) queueMicrotask(() => void look(one.id).catch(() => {}));
    }
    if (item.state !== "draft") return add(item);
    if (!isEmpty(fieldAt(key))) return intoField(item);
    // An emptied one takes along what it took in.
    drop((other) => other === draftAt(key));
    add(item);
  };
  // Leave a closed tab's queue under its original lock until somebody opens that chat or its reply ends.
  // A tab following another chat may read the reply, but must not take the waiting questions from a reload.
  const elsewhere = signal<ReadonlyMap<string, ReadonlyMap<string, string>>>(new Map());
  const needed = (chat: string, after: string) => {
    if (state().selectedId === chat) return true;
    const reply = lastReply(chat);
    return reply?.id === after && !isOpen(reply) && open() && !conversationOf(chat)?.behind;
  };
  let close = () => {};
  let closed = new Promise<void>(() => {});
  const aborted = new Promise<undefined>((resolve) => { lifetime.addEventListener("abort", () => resolve(undefined), { once: true }); });
  /**
   * Waits for the end of another window and goes on with what it left. Its lock is held until all of that is written as
   * this one's, so nobody else does. Resolves once it shows. `ifFree`: does not wait, and tells whether that one is closed.
   */
  const take = (window: string, ifFree?: true) => new Promise<boolean>((resolve, reject) => {
    const [used, until] = [records!, closed];
    used.take(window, async () => {
      const left = await onDevice(Promise.race([used.left(window), aborted]));
      // This one may be closed by now, or another window itself.
      if (!left || lifetime.aborted || used !== records) return resolve(true);
      // One of this window's own was there: so its lock was lost.
      if (left.messages.some(({ id }) => find(id))) {
        resolve(true);
        return untracked(beginAnew);
      }
      // On startup this may be the only tab. Recover even a chat whose first question never arrived.
      const later = new Map<string, string>();
      const taken = left.messages.filter((item) => {
        if (item.state === "draft" && tabs?.remember) return previous.includes(window);
        if (ifFree || !tabs || item.state !== "waiting" || !item.queued || needed(item.place, item.queued.after)) return true;
        later.set(item.place, item.queued.after);
        return false;
      });
      untracked(() => batch(() => {
        if (later.size) elsewhere.update((all) => new Map(all).set(window, later));
        for (const item of taken) goOnWith(item);
      }));
      if (!ifFree && left.messages.length) engine.reconnect();
      // A new chat or its latest turn can arrive after the window closes. The normal change feed
      // catches up on reconnect if this read fails.
      for (const [chat, after] of later) if (lastReply(chat)?.id !== after) void engine.refresh?.(chat).catch(() => {});
      if (left.whole) resolve(true); else reject(new Error("Not all could be read."));
      if (asks) void lookForChats().catch(() => {});
      // Another one may have gone on with it first. Then the end of that one is waited for.
      if (!ifFree && !left.messages.length) whole = false;
      // `read` is a part of a flush already.
      if (!ifFree) void flush();
      await Promise.race([until, new Promise<void>((done) => {
        const check = () => {
          if (left.whole && used === records && previous.includes(window) && !taken.some(({ state, id }) => state === "draft" && used.isLeft(id))) {
            remember(previous.filter((id) => id !== window));
          }
          if (!taken.some(({ id }) => used.isLeft(id))) { checks.delete(check); done(); }
        };
        checks.add(check);
        check();
      })]);
    }, ifFree).then(() => resolve(false), reject);
  });
  /** The windows whose end is waited for. */
  const watched = new Set<string>();
  const watch = (window: string) => {
    if (watched.has(window)) return;
    watched.add(window);
    void take(window).catch(missed).finally(() => watched.delete(window));
  };
  const tellOfThis = () => { if (!lifetime.aborted) tabs?.tell([lockOf(own)]); };
  /** Each window that opens is told to the others, and they answer: so all wait for each other's end, whoever writes first. */
  const meet = (window: string) => {
    if (watched.has(window)) return;
    watch(window);
    tellOfThis();
  };
  const read = async () => {
    let failure: unknown;
    // A handoff can fail while this snapshot is in flight. Keep its request for another read.
    whole = true;
    const used = records;
    if (!used) return;
    const windows = await onDevice(used.windows());
    // A fresh tab can take closed pages, including one temporarily locked for recovery.
    if (previous.includes(FRESH)) {
      const closed: string[] = [];
      for (const window of windows) {
        const holder = await used.holder?.(lockOf(window));
        if (!holder || holder === page) closed.push(window);
      }
      remember(closed);
    }
    // Two tabs may reload together. Claim our own drafts before looking for queues elsewhere.
    for (const window of new Set([...previous, ...windows])) await take(window, true).then(async (isClosed) => {
      if (isClosed) return;
      // A duplicate inherited a live page's history. Our own page may still be finishing a save.
      if (previous.includes(window)) {
        const holder = await used.holder?.(lockOf(window));
        if (holder && holder !== page) remember(previous.slice(0, previous.indexOf(window)));
      }
      watch(window);
    }, (error) => { failure = error; });
    if (failure) throw failure;
  };
  /** Who has the lock of this window while it lives: this page. */
  let page: string | undefined;
  const recordsIn = async (opened: ChatStorage | undefined) => {
    available.set(Boolean(opened));
    if (!opened) return;
    records = createRecords(opened, own);
    // Nobody would free a lock that is taken from now on. What is still written belongs to a closed window at once.
    if (lifetime.aborted) return;
    const until = closed = new Promise<void>((resolve) => { close = resolve; });
    await onDevice(records.hold(until));
    page = await records.holder?.(lockOf(own));
    tellOfThis();
    await read().catch(missed);
  };
  const noRecords = () => { records = undefined; return recordsIn(undefined); };
  let kept = Promise.resolve();
  const start = (from = device) => {
    // Even a page that closes before the device opens can have last words to write.
    previous = tabs?.remember?.(own) ?? [];
    if (tabs?.remember && !previous.length) remember([FRESH]);
    kept = onDevice(from).then(recordsIn, (error: unknown) => {
      if (error instanceof KeyLost) startOver.set(error.startOver);
      return noRecords();
    }).catch(noRecords);
  };
  start();
  // Its last words are written before another window goes on with them. A device that does not answer holds nobody up: a late write does not count.
  lifetime.addEventListener("abort", () => void Promise.race([flush().then(flush), new Promise((resolve) => setTimeout(resolve, NOTED_WITHIN))]).finally(() => close()), { once: true });

  // What goes, and when.

  /** Chats whose reply was being written when last seen. */
  const running = new Set<string>();
  /** Recovered questions for which we have not yet seen the reply they waited for. */
  const resuming = new Set<string>();
  /**
   * The messages that may go by themselves, each with its chat. After a reload only a queue for a
   * particular reply can resume. A failed proof or a new reply ends this permission.
   */
  const due = signal<ReadonlyMap<string, string>>(new Map());
  /** The messages that are to go, while the device notes that. */
  const leaving = signal<ReadonlySet<string>>(new Set());
  const saving = signal<ReadonlySet<string>>(new Set());
  /** The messages that this page sent, whether they arrived or not. */
  const sentHere = new Set<string>();
  /** Chats whose reply is stopped to make way for a message, or with one that was written after Stop: each with that message. */
  const hurried = new Map<string, string>();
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
  const waiting = (id: string) => queueAt(id).length > 0 || [...elsewhere().values()].some((chats) => chats.has(id));
  effect(() => {
    if (lifetime.aborted) return;
    for (const [window, chats] of elsewhere()) {
      if (![...chats].some(([chat, after]) => needed(chat, after))) continue;
      untracked(() => {
        elsewhere.update((all) => { const rest = new Map(all); rest.delete(window); return rest; });
        void take(window).catch(missed);
      });
    }
  });
  // A chat not shown here may still have only its title. Read it without changing the selection.
  effect(() => {
    if (lifetime.aborted || !open()) return;
    const ids = state().conversations.filter(({ id, body }) => body === "absent" && waiting(id)).map(({ id }) => id);
    if (ids.length) untracked(() => void engine.readAll?.(ids));
  });
  /** The model that this message can go to now, if it can. */
  const mayGo = (message: Waiting) => {
    const chat = due().get(message.id);
    const conversation = chat === undefined ? undefined : conversationOf(chat);
    // The engine takes none for these, nor while a reply is written.
    if (!chat || !conversation || !open() || editing() === message.id || conversation.body || conversation.behind || conversation.binnedUntil || isOpen(lastReply(chat))) return undefined;
    if ((message.place === NEW && place(chat) !== NEW) || inChat(chat, message.id)) return undefined;
    if (message.queued && message.model && readyFor && !readyFor(message.model)) return undefined;
    return given(message, chat) ? message.model || modelFor(chat) : undefined;
  };
  const isGoing = (key: string) => messages().some((message) => message.place === key && leaving().has(message.id));
  /** It does not go now. `waits`: it does as soon as it can. */
  const stay = (id: string, waits = false) => {
    const sending = find(id);
    if (sending && lacksPage(sending)) {
      disallow([sending]);
      return change(id, (one) => ({ ...one, ...forUser(one), place: NEW }));
    }
    if (!waits) disallow([{ id }]);
    if (!sending?.mine) return;
    change(id, ({ mine: _, ...message }) => message.edits ? { ...message, offered: true, back: true } : { ...message, state: "waiting" });
  };
  /** Looks again at what the message may read, and gives a chat that begins with it what was chosen for that. Rejects when the message cannot have its own. */
  const giveFolders = async (folders: FolderChoice, { place: from, chat, edits, folders: wanted = [] }: Waiting) => {
    if (wanted.length) await folders.refresh();
    if (from !== NEW || !chat || edits) return;
    await folders.attach(chat, foldersAt(NEW));
    if (!wanted.every((id) => folders.attached(chat).includes(id))) throw new Error("A folder could not be added.");
  };
  /** Notes on this device that the message is on its way, and only then lets it `go`: so one that has gone does not come back. */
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
      for (const one of [id, ...find(id)?.replaces?.map((taken) => taken.id) ?? []]) await look(one);
      const message = untracked(() => find(id));
      if (message && folders) await untracked(() => giveFolders(folders, message));
      // If nothing else could come back, it goes also when the device fails, or does not answer. What was being written before counts too.
      const must = () => message && records?.mustNote(message);
      limit = setTimeout(() => {
        if (!must()) return start();
        saving.update((all) => new Set(all).add(id));
        end(() => stay(id));
      }, NOTED_WITHIN);
      await kept;
      if (records && message) {
        const { attachments } = await onDevice(records.fill(message));
        change(id, (now) => ({ ...now, attachments }));
        await inTurn(() => save(id)).catch((error) => { if (must()) throw error; });
      }
      start();
    } catch {
      // Nobody can say whether it arrived before, its picture cannot be read, or it could come back.
      end(() => stay(id));
    } finally {
      saving.update((all) => all.has(id) ? new Set([...all].filter((other) => other !== id)) : all);
    }
  };
  /** Sends a message that was noted, if it still can go. */
  const send = (id: string, queued: boolean) => {
    const message = find(id);
    if (!message?.mine) return;
    const key = message.place;
    const chat = due().get(id);
    const model = mayGo(message);
    // One of its pictures is gone.
    if (message.attachments.some(lacksData)) return stay(id);
    sentHere.add(id);
    // Without a connection it waits for that.
    const chosen = foldersAt(key);
    if (!chat || !model || !engine.send({ id, ...contentOf(message), ...computerIn(chat), ...asSent(message) }, model, chat)) return stay(id, Boolean(chat && !model));
    const rest = queueAt(key);
    disallow([message]);
    if (conversationOf(chat)?.temporary) messages.update((all) => all.filter((other) => other.id !== id));
    if (rest.length) {
      running.add(chat);
      const after = lastReply(chat)?.id;
      for (const { id, queued } of rest) if (queued && after) change(id, (one) => ({ ...one, queued: { after } }));
      void flush();
    }
    if (key === chat) return;
    // It may have been changed while the message was noted.
    void folders?.attach(chat, chosen);
    // What else was written on the page of the new chat goes on in it.
    for (const other of rest) if (queued || due().get(other.id) === chat) change(other.id, (one) => ({ ...one, place: chat, chat }));
    const draft = draftAt(key);
    if (draft) change(draft.id, (one) => ({ ...one, place: chat, chat }));
    fields.update(({ [key]: field = NO_DRAFT, ...others }) => ({ ...others, [chat]: field }));
  };
  const order = (before?: number, after?: number) => after === undefined ? Math.max(Date.now(), (before ?? 0) + 1) : before === undefined ? after - 1 : (before + after) / 2;
  const depart = (message: Waiting, chat: string, queued: boolean) => {
    add({ ...message, chat, state: "sending", mine: true });
    // If the page closes before it goes, it is written all the same.
    touch(message.id);
    if (conversationOf(chat)!.temporary) send(message.id, queued); else void leave(message.id, () => send(message.id, queued));
  };
  const sendNow = (message: Waiting, chat: string) => {
    allow(message, chat);
    if (isEmpty(message) || !mayGo(message)) { disallow([message]); return false; }
    depart(message, chat, false);
    return true;
  };
  /** The draft as a message, which takes its record along. */
  const fromDraft = (key: string, chat: string, model: string, at = order(queueAt(key).at(-1)?.order)): Waiting =>
    ({ id: crypto.randomUUID(), ...draftAt(key), ...contentOf(fieldAt(key)), state: "waiting", place: key, chat, order: at, model, ...computerAsSent(chat), ...someOf(foldersAt(key)) });
  const enqueue = (message: Waiting) => { add(message); touch(message.id); emptyField(message); void flush(); };
  /** The draft went with the message. What is chosen for a chat not begun stays. */
  const emptyField = ({ place: key, chat, folders }: Waiting) => {
    fields.update(({ [key]: _, ...others }) => others);
    if (key === NEW && folders) add({ id: crypto.randomUUID(), state: "draft", place: NEW, chat, order: Date.now(), text: "", attachments: [], folders, ...computerIn(chat) });
  };
  effect(() => {
    if (lifetime.aborted) return;
    for (const key of new Set(messages().filter((message) => message.state === "waiting").map((message) => message.place))) {
      const queue = queueAt(key);
      const [first] = queue;
      if (!first) continue;
      const reply = lastReply(key);
      const resumes = reply && first.queued?.after === reply.id && !isGoing(key) && resuming.delete(first.id);
      if (isOpen(reply)) {
        if (!first.queued || first.queued.after === reply?.id) running.add(key);
        untracked(() => disallow(queue));
        continue;
      }
      if (reply && (running.delete(key) || resumes)) {
        // Another one may stand before it by now, from a window that closed.
        const wanted = queue.find(({ id }) => id === hurried.get(key));
        hurried.delete(key);
        const isNext = !first.held && (!first.queued || first.queued.after === reply.id) && !failed() && reply.status === "done" && !reply.truncated;
        if (isNext && !wanted) alone.add(first.id);
        if (wanted || isNext) untracked(() => allow(wanted ?? first, key));
      }
      const next = queue.find(({ id }) => due().has(id));
      if (!next) continue;
      const chat = due().get(next.id)!;
      const conversation = conversationOf(chat);
      // Leaving a new chat ends it.
      const left = key === NEW && (!conversation || place(chat) !== NEW);
      if (left || conversation?.binnedUntil || !readable(chat, next) || given(next, chat) === false) {
        untracked(() => { disallow(queue); if (left) onLeft(); });
        continue;
      }
      // One after the other. A receipt may still arrive for this question or for the preceding one.
      if (next.queued && (unsure.has(next.id) || messages().some((one) => one.place === key && one.state === "sending" && one.queued?.after === next.queued?.after))) continue;
      if (!isGoing(key) && mayGo(next)) untracked(() => depart(next, chat, true));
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

  // Sent before the settings were read: now it is known whether the computer was off for all chats.
  effect(() => {
    const { settings, history } = state();
    if (!history.settingsHeard) return;
    for (const message of messages()) if (message.state === "waiting" && !message.held && message.computer === undefined) untracked(() => change(message.id, (one) => ({ ...one, computer: settings.computer !== false })));
  });

  // What has arrived, and what is gone.

  /** The chat has this message, so it goes from here. `text`: what it says there. Words that were changed here since stay. */
  const arrived = (id: string, text?: string): void => batch(() => {
    unsure.delete(id);
    const message = find(id);
    for (const message of messages()) {
      const taken = message.state !== "sending" || leaving().has(message.id) ? message.replaces?.find((one) => one.id === id) : undefined;
      if (!taken) continue;
      touch(id);
      const rest = { ...withoutTaken(message, taken), replaces: message.replaces!.filter((one) => one !== taken) };
      if (isEmpty(rest)) drop((other) => other.id === message.id);
      else change(message.id, () => rest);
    }
    if (message && text !== undefined && ![text.trim(), cameAs.get(id)?.trim()].includes(message.text.trim())) anew(message, forUser(message));
    else drop((one) => one === message);
    void flush();
  });
  // One can also come late, from a window that is closed. That the page shows what it sent itself says nothing.
  effect(() => {
    for (const { id, chat } of messages()) {
      const there = sentHere.has(id) ? undefined : inChat(chat, id);
      if (there) untracked(() => arrived(id, there.erased ? undefined : textOf(there)));
    }
  });
  /** That chat is none, as its first message never arrived. What was written behind it goes back to the page of a new one. */
  const bringBehind = (chat: string) => batch(() => {
    for (const message of messages()) {
      if (message.place !== chat || message.mine) continue;
      if (message.state === "sending") { change(message.id, (one) => ({ ...one, place: NEW })); continue; }
      const fits = message.state === "draft" && isEmpty(fieldAt(NEW));
      // Of two drafts one that only ever had folders gives way. It has no record, so nothing that was written goes with it.
      const here = draftAt(NEW);
      const isBare = (one: Waiting) => one.state === "draft" && isEmpty(one) && !one.replaces?.length && !records?.has(one.id) && !unsure.has(one.id);
      const over = here && (isBare(message) ? message : fits && isBare(here) ? here : undefined);
      if (over) messages.update((all) => all.filter(({ id }) => id !== over.id));
      if (over === message) continue;
      if (message.state === "draft" && !fits) { intoField({ ...message, place: NEW }); continue; }
      change(message.id, (one) => ({ ...one, place: NEW, ...!fits && { state: "waiting", held: true, model: one.model ?? "" } }));
    }
  });
  /** Asks whether a message from before has arrived. Rejects when nobody can say. */
  const look = async (id: string) => {
    const chat = unsure.get(id);
    if (chat === undefined) return;
    const isOver = () => lifetime.aborted || unsure.get(id) !== chat;
    const settled = () => {
      unsure.delete(id);
      if (find(id)?.queued) messages.update((all) => [...all]);
    };
    const toldBy = ({ data }: { data: string }) => {
      const message = data ? decodeMessage(data) : undefined;
      arrived(id, !message || message.erased ? undefined : textOf(message));
    };
    const before = find(id);
    if (!chat) return settled();
    const edits = before?.edits;
    const here = (await storage.records([chat], undefined, true)).filter((item) => item.chat === chat);
    if (isOver()) return;
    const copy = here.find((item) => item.id === id);
    if (copy) return toldBy(copy);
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
    if (stored) return toldBy(stored);
    if (deleted || (original && decodeMessage(original.data).erased)) return arrived(id);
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
  /** Does a removal, and rejects if this device still has something of it. */
  const removed = async (concerns: (message: Unsent) => boolean, remove: () => void) => {
    const gone = messages().filter(concerns);
    remove();
    await flush();
    if (records && gone.some(({ id }) => dirty.has(id))) throw new Error("This device still has an unsent message.");
  };
  /** Takes messages that the user deleted off this device, with all that came back of them. */
  const erase = (ids: readonly string[]) => untracked(() => {
    const isGone = ({ id, edits, state: is }: Unsent) => is === "sending" && (ids.includes(id) || Boolean(edits && ids.includes(edits)));
    return removed(isGone, () => drop(isGone));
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

  /** Takes what was written in this window for these chats, or for all, off the device for good. Other windows do it themselves, once they hear that a chat is gone. `everywhere`: all that is on this device, as the chats themselves are deleted with their key. */
  const clear = (chats?: readonly string[], everywhere = false) => untracked(async () => {
    await kept;
    const keys = chats ?? [...Object.keys(fields()), ...messages().map((message) => message.place)];
    await removed(isFor(keys), () => forget(keys));
    if (everywhere && records) await inTurn(() => records!.clear());
    if (!chats) onForget?.();
  });

  /** Of the chats that something was written for some may be gone, or never came to be. */
  const lookForChats = async () => {
    const keys = new Set(messages().map((message) => message.place));
    await loaded;
    const { conversations, history } = engine.state();
    // Of a chat whose first message may not have arrived nobody can say yet whether it is gone.
    const missing = [...keys].filter((key) => key !== NEW && !conversations.some(({ id }) => id === key) && !messages().some((message) => message.state === "sending" && message.place === NEW && message.chat === key));
    if (!missing.length || history.state !== "ready" || history.unreadable) return;
    // Nobody deleted them here, and no list tells a chat that never came to be from one that was deleted long ago. So the words stay.
    await leaveWaiting(missing, (gone) => gone.forEach(bringBehind));
  };
  void kept.then(async () => {
    if (!records || lifetime.aborted) return;
    engine.reconnect();
    asks = true;
    lookAtAll();
    void flush();
    await lookForChats();
  }).catch(() => {});

  tabs?.hear((news) => {
    const [, window] = news[0]?.split(lockOf("")) ?? [];
    if (window) void kept.then(() => meet(window));
    else void erase(news).catch(() => {});
  }, lifetime);

  /** The page shows again. */
  const back = async () => {
    await kept;
    if (!records || lifetime.aborted) return;
    const { holder } = records;
    // After what was being written just then.
    await inTurn(async () => { if (await holder?.(lockOf(own)) !== page && !lifetime.aborted) untracked(beginAnew); });
  };

  const queue = () => queueAt(place());
  // A first send whose chat never came into existence stays separate on the new chat page.
  const pending = computed(() => messages().filter((message) => message.state === "sending" && !message.mine && !message.back && (message.chat === state().selectedId || (
    place() === NEW && message.place === NEW && state().history.state === "ready" && !conversationOf(message.chat!)
  ))));
  /** The edits that did not arrive. They wait for the user in the place of the message they are to change. */
  const returned = computed((): readonly ReturnedEdit[] => messages().flatMap(({ id, text, chat, edits, offered }) => offered && edits ? [{ id, text, at: shownVersion(conversationOf(chat!), edits) }] : []));
  return {
    lasting, late, startOver,
    // Check again on every device reply. A write can finish while an unrelated read is still overdue.
    lateSave: computed(() => late() && waitingOnDevice() > 0 && messages().some((message) =>
      !isEmpty(message) && toStore(message.id) && (saving().has(message.id) || records?.isNew(message) !== false))),
    /** Deletes what this device cannot read any more, and keeps all that is written from now on. */
    async keepAgain() {
      start(Promise.resolve(await startOver()!()));
      startOver.set(undefined);
      for (const { id } of messages()) touch(id);
      await kept;
    },
    back,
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
    /** The folders chosen for the next message of a chat, by id. */
    folders: (chat?: string) => foldersAt(place(chat)),
    /** Keeps them with the draft of a chat not begun. Returns false for a chat that has its own. */
    chooseFolders(ids: readonly string[], chat?: string) {
      if (place(chat) !== NEW) return false;
      const draft = draftAt(NEW);
      if (draft) change(draft.id, (one) => ({ ...one, folders: ids }));
      else add({ id: crypto.randomUUID(), state: "draft", place: NEW, chat: state().selectedId, order: Date.now(), text: "", attachments: [], folders: ids, ...computerIn() });
      return true;
    },
    /** Whether a queued message of the open chat cannot go with what it was sent with. */
    lacksFolder: (message: Waiting) => given(message, state().selectedId) === false,
    /** Whether the computer is off in the open chat. */
    withoutComputer: () => isWithoutComputer(),
    /** Notes with what is written for the open chat and not sent whether the computer is off there. */
    noteComputer: (on: boolean) => batch(() => {
      const key = place();
      turnedOff.update((all) => new Set([...all].filter((chat) => chat !== state().selectedId)));
      for (const { id } of messages().filter((message) => message.place === key && isUnsent(message) && (message.computer === false) === on)) change(id, (message) => ({ ...message, computer: on ? undefined : false }));
    }),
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
    waiting,
    /** Also follow the list and settings in the background while a queue needs them. */
    following: () => elsewhere().size > 0 || messages().some(({ state, mine, queued }) => queued && (state === "waiting" || mine)),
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
      const message = fromDraft(place(chat), chat, model);
      if (!sendNow(message, chat)) return false;
      emptyField(message);
      return true;
    }),
    /** The Ask window writes in its own chat, even before the first message arrives. */
    sendTo: (chat: string, text: string, model: string) =>
      batch(() => sendNow({ id: crypto.randomUUID(), state: "waiting", place: chat, chat, order: order(), model, text, attachments: [], ...computerAsSent(chat), ...place(chat) === NEW && { first: true } }, chat)),
    /** What is being sent to a chat and is not in it yet: shown there at once. */
    departing: (chat: string): readonly UserMessage[] => messages().flatMap(({ id, text, attachments, mine, edits, chat: to, order }) => mine && !edits && to === chat && !inChat(chat, id)
      ? [{ role: "user", id, parentId: null, createdAt: order, parts: draftParts({ text, attachments }) }] : []),
    returned,
    /** Notes an edit on this device, and only then sends it. `again`: the one that had come back, if it is not another beside it. */
    async edit(messageId: string, text: string, model: string, again?: string) {
      const chat = state().selectedId;
      const original = conversationOf(chat)?.messages.find(({ id }) => id === messageId);
      if (!original) return;
      if (conversationOf(chat)!.temporary) return void engine.edit(messageId, { text }, model, chat);
      const before = find(messageId);
      // One that never arrived has no place to come back to: the new wording takes it over.
      const edits = before ? before.edits : messageId;
      const old = messages().filter((message) => message === before || message.id === again);
      const id = crypto.randomUUID();
      messages.update((all) => all.filter((message) => !old.includes(message)));
      for (const message of old) dirty.delete(message.id);
      add({ id, state: "sending", mine: true, place: before?.place ?? chat, chat, order: order(), text, attachments: attachmentsOf(original), edits, ...computerAsSent(chat), ...someOf(foldersAt(chat)), replaces: old.flatMap((message) => [takenOf(message), ...message.replaces ?? []]) });
      touch(id);
      await new Promise<void>((resolve) => {
        void leave(id, () => {
          sentHere.add(id);
          const message = find(id);
          if (message?.mine && !(given(message, chat) && engine.edit(messageId, { id, text, ...asSent(message) }, model, chat))) stay(id);
          resolve();
        }).then(resolve);
      });
    },
    /** The user gave up an edit that had come back. */
    endEdit: (id: string) => drop((message) => message.id === id),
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
      messages.update((all) => all.map((item) => item.id === id ? { ...item, missing: undefined } : item));
      // It may have arrived since. Without an answer it is as it was.
      const isAnswered = await look(id).then(() => true, () => false);
      if (!isAnswered) return messages.update((all) => all.map((item) => item.id === id ? { ...item, missing: true } : item));
      const still = pending().find((item) => item.id === id && item.missing);
      if (still && key === place()) intoField({ ...still, place: key });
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
      if (saving().has(next.id)) return "saving";
      if (failed()) return "unverified";
      if (next.attachments.some(lacksData)) return "picture";
      if (!readable(state().selectedId, next)) return "images";
      if (given(next, state().selectedId) === false) return "folder";
      // The reply they waited for was deleted.
      if (!reply) return "closed";
      return reply.status === "stopped" ? "stopped" : reply.status === "done" && !reply.truncated ? "closed" : "failed";
    },
    /** Puts the draft at the end of the queue. */
    enqueueDraft: (model: string, chat = state().selectedId) => batch(() => {
      const key = place(chat);
      if (isEmpty(fieldAt(key))) return false;
      // Written after Stop, it does not wait for the user again.
      const message = fromDraft(key, chat, model);
      if (!queueAt(key).length) lastReply(key)?.run.state === "cancelling" ? hurried.set(key, message.id) : hurried.delete(key);
      const reply = lastReply(key);
      if (reply && isOpen(reply)) message.queued = { after: reply.id };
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
      const message = queue().find((one) => one.id === id);
      if (!message) return;
      // It is as if it was sent now, with what stands below it.
      const now = { ...message.held ? { computer: message.computer } : computerAsSent(state().selectedId), // A research reads none, whatever is chosen for the next question.
        ...!message.research && folders?.known(state().selectedId, message.folders ?? []) ? someOf(foldersAt(message.place)) : { folders: message.folders } };
      if (message.text === text && message.computer === now.computer && (message.folders ?? []).join() === (now.folders ?? []).join()) return;
      if (!unsure.has(id)) return change(id, (one) => ({ ...one, text, ...now }));
      const chat = due().get(id);
      const next = anew(message, { text, ...now });
      if (chat) allow(next, chat);
    }),
    removeQueued: (id: string) => drop((message) => message.id === id),
    moveQueued: (id: string, step: number) => {
      const all = queue();
      const from = all.findIndex((message) => message.id === id);
      const rest = all.filter((message) => message.id !== id);
      const to = Math.max(0, from + step);
      if (from >= 0) change(id, (message) => ({ ...message, order: order(rest[to - 1]?.order, rest[to]?.order) }));
    },
    /** Sends one before all others, and stops the reply being written for it. Without an id the first. One that is gone sends no other. */
    sendQueued: (id?: string) => batch(() => {
      if (id && !queue().some((message) => message.id === id)) return;
      const chat = place();
      const first = queue()[0];
      if (id && first && first.id !== id) change(id, (message) => ({ ...message, order: first.order - 1 }));
      const [next] = queue();
      if (next) alone.delete(next.id);
      // The user sends it only now.
      if (next?.held) change(next.id, ({ held: _, ...message }) => ({ ...message, ...computerAsSent(state().selectedId) }));
      if (!isOpen(lastReply(chat))) return next && allow(next, state().selectedId);
      if (next) hurried.set(chat, next.id);
      engine.stop();
    }),
  };
}
