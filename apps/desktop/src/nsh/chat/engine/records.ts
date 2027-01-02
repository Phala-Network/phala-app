// Saves chats as records: only what changed, in order, and never over what
// another tab or device wrote meanwhile.
import { rememberRemoval } from "./move";
import { offered } from "./trial";
import { dateFits, deleteDate } from "./auto-delete";
import { type ChatHead, type ChatRecord, type ChatStorage, type DeleteDate, type HeadChange, RevisionConflict, type Shown } from "./storage";
import { bothNotes, changedIn, decode, decodeMessage, documentIn, encode, encodeMessage, givenWay, type Head, headOf, type HeadNote, isChat, isComputer, isImport, isProject, joinNote, mergeHead, mergeMessage, mergeProject, NewerVersion, recordsOf, type SettingsNote, settingsNoteIn, settingsNow, same, type StoredDocument, type StoredComputer, type StoredProject, withChange, withNote, withSettings } from "./stored";
import { isUsable } from "./compaction";
import { titlesIn } from "./research";
import { activePath, attachmentsOf, choose, covers, eraseFrom, filesGivenIn, shellOf, textOf, withFollowing } from "./tree";
import { type AssistantMessage, ChatError, type ChatSettings, type Conversation, type Memory, type Message, type Project, type RemovalWaits, type SavedComputer, type TurnStore } from "./types";
import type { Bytes } from "../service/bytes";

interface RecordsOptions {
  storage: ChatStorage;
  /** The account's id. It is also the place of the settings. */
  account: string;
  find: (id: string) => Conversation | undefined;
  /** Takes over what another tab or device wrote. */
  update: (id: string, change: (conversation: Conversation) => Conversation) => void;
  onUnsaved: (unsaved: boolean) => void;
  /** The settings as they are now, with what is not stored yet. */
  onSettings: (settings: ChatSettings) => void;
  retryDelay: (attempts: number) => number;
  /** Ends what is still repeated. */
  signal: AbortSignal;
  /** The chat on the screen. */
  shown: () => string;
  newId: () => string;
  /** What was deleted here is back, as it had changed since the user was asked. */
  onBack: (chats: readonly string[]) => void;
  /** Called once a message of the user is stored. */
  onStored?: (messageId: string) => void;
}

/** What other devices changed, apart from the chats that were in the list already. */
interface News {
  added: Conversation[];
  projects: Project[];
  /** Chats and projects that were deleted. */
  /** Entries that are deleted for good, whether or not they were here. */
  gone: string[];
  /** Chats and projects that another window deleted, and the service has not confirmed it. */
  hidden: string[];
  /** What was deleted here and is back, as it had changed since the user was asked. */
  back: string[];
  settings?: ChatSettings;
  /** There are other settings, which this version cannot read. */
  settingsUnreadable?: boolean;
  /** How many chats this version cannot read, in all. */
  unreadable: number;
  /** Chats in the list of which something newer is not here yet, or cannot be read: `catchUp` tries again. */
  late: string[];
}

/** What came of something that was to be done to all chats. */
interface Done {
  /** Chats that it was not done to. Empty when only the service has yet to confirm it. */
  left?: ReadonlySet<string>;
  /** Something was left alone that this version does not know, and that may be a chat. */
  unknown: boolean;
}

/** Something that was deleted, erased or replaced, and can be brought back. */
export interface RemovedEntry {
  chat: string;
  /** When that was. */
  at: number;
  /** What was deleted whole, if it can be read. */
  kind?: "chat" | "project" | "computer";
  /** Of the chat or project, if it can be read. */
  title?: string;
  /** Only this message of a chat that is there. */
  message?: { id: string; text: string; by: Message["role"]; data: string; images: readonly string[] };
}
export interface RemovedList {
  /** The last one first. */
  entries: readonly RemovedEntry[];
  /** Some of it had to go early, as the storage was full. */
  evicted: boolean;
}

/** Of a record beside the one that describes the chat. Throws when it has not the form of one: whoever passes it over would take the rest for all there is. */
function roleOf({ id, data }: ChatRecord): string {
  const { role, id: own, parentId, createdAt, parts, erased } = decode<Partial<Omit<Message, "role">> & { role?: string }>(data);
  if (role === "document" && own === id) return role;
  const isPlaced = own === id && (parentId === null || typeof parentId === "string") && typeof createdAt === "number";
  if (typeof role !== "string" || !role || !isPlaced || !(erased === true || Array.isArray(parts))) throw new Error("This record is damaged.");
  return role;
}
/** Not a summary of messages, or something a newer version stores beside them. */
const isMessage = (record: ChatRecord) => ["user", "assistant"].includes(roleOf(record));
/** What was read of a chat, or why nothing of it could be. `missing`: why there may be more. */
type ReadChat = { messages: Message[]; compactions: AssistantMessage[]; missing?: unknown } | ReturnType<typeof whyUnread>;
/** What `Conversation.body` says of a chat that could not be read. */
export const whyUnread = (error: unknown) => error instanceof NewerVersion ? "newer" : "failed";
const isCompaction = (message: Message): message is AssistantMessage => message.role === "assistant" && Boolean(message.compaction);
const inOrder = <T extends Message>(messages: readonly T[]) => [...messages].sort((a, b) => a.createdAt - b.createdAt);
function byChat(records: readonly ChatRecord[]) {
  const chats = new Map<string, ChatRecord[]>();
  for (const record of records) {
    const found = chats.get(record.chat);
    if (found) found.push(record);
    else chats.set(record.chat, [record]);
  }
  return chats;
}
const imagesOf = ({ parts }: Message) => parts.flatMap((part) => part.type === "image" ? part.id : part.type === "tool" ? part.output?.file?.blob ?? [] : []);
/** What a message is known by in a list. A research that was stopped has no text yet. */
const wordsOf = (message: Message) => textOf(message) || titlesIn(message.parts);
/** What a deletion of a computer that waits is noted as. */
const COMPUTER: StoredComputer["kind"] = "computer";
/** Whether there is anything on it. A reply that never used it leaves an empty one. */
const holds = ({ files, uploads, pending }: StoredComputer) => Boolean(files || uploads?.length || pending?.length);
/** What the device needs so that an account's devices end up with one computer: the same choice, whatever the order. */
const firstComputer = (computers: ReadonlyMap<string, StoredComputer>) =>
  [...computers].sort(([a, { files: first }], [b, { files: second }]) => Number(Boolean(second)) - Number(Boolean(first)) || (a < b ? -1 : 1)).at(0);

export type Records = ReturnType<typeof createRecords>;

export function createRecords({ storage, account, find, update, onUnsaved, onSettings, onStored, onBack, shown, newId, retryDelay, signal }: RecordsOptions) {
  const revisions = new Map<string, number>();
  /** What the last known revision holds. */
  const storedMessages = new Map<string, Message>();
  /** Deleted here before this device knew that they had arrived: they still have to go. */
  const leaving = new Set<string>();
  const heads = new Map<string, Head>();
  const images = new Set<string>();
  const projects = new Map<string, StoredProject>();
  /** Entries outside the bin that this version cannot read: chats that are not in the list, and projects that are shown as they were. */
  const unreadable = new Set<string>();
  /** Chats in the list that have a newer head than the one that could be read. */
  const staleHeads = new Set<string>();
  /** Entries of a kind that a later version of the app added. */
  const others = new Set<string>();
  /** One, unless two devices each made the first. */
  const computers = new Map<string, StoredComputer>();
  let making: Promise<void> | undefined;
  const place = (chat: string, id: string) => `${chat}/${id}`;
  const remember = (message: Message) => {
    storedMessages.set(message.id, message);
    if (message.erased) leaving.delete(message.id);
  };
  const noteStored = (message: Message) => {
    const first = !storedMessages.has(message.id);
    remember(message);
    if (first && message.role === "user") onStored?.(message.id);
  };
  let settings: ChatSettings = { instructions: "" };
  /** What was changed in the settings here and is not stored yet. */
  let changes: SettingsNote = {};
  /** What this tab noted of it last, and whether this device keeps it when the app ends. */
  let settingsNote: { note: SettingsNote; stays: boolean } = { note: {}, stays: false };
  const settingsNew = () => withSettings(settings, changes);
  const known = ({ chat, id, revision }: ChatRecord) => revisions.set(place(chat, id), revision);

  // One write after another, so an older state never lands on a newer one. Nothing in here may
  // wait until a deletion or a restore is delivered: that waits for these writes.
  let writes = Promise.resolve();
  const unsaved = new Set<string>();
  const enqueue = (id: string, task: () => Promise<void>) => {
    writes = writes.then(task).then(() => unsaved.delete(id), () => unsaved.add(id)).then(() => onUnsaved(unsaved.size > 0));
  };

  /** What was changed of chats in the list and storage may not have yet, and whether this device keeps it when the app ends. */
  const noted = new Map<string, { note: HeadNote; stays: boolean }>();
  let notes: Promise<unknown> = Promise.resolve();
  /** Notes what of the chat's head is not stored, or that all is. */
  const note = (id: string) => {
    const at = Date.now();
    notes = notes.then(async () => {
      const [base, conversation, last] = [heads.get(id), find(id), noted.get(id)];
      const head = base && conversation && nextHead(conversation);
      const now = head ? changedIn(base, head, last?.note ?? {}, at) : {};
      const some = Object.keys(now).length > 0;
      // What did not stay is noted whole again.
      const before = some && !last?.stays ? {} : last?.note ?? {};
      if (!storage.note || (some ? last?.stays && encode(last.note) === encode(now) : !last)) return;
      const stays = await storage.note(id, (there) => joinNote(there, before, now)).catch(() => false);
      if (some) noted.set(id, { note: now, stays });
      else noted.delete(id);
    });
  };
  const noteSettings = () => {
    const note = changes;
    notes = notes.then(async () => {
      const before = settingsNote.stays ? settingsNote.note : {};
      const stays = await storage.note?.(account, (there) => joinNote(there, before, note)).catch(() => false) ?? false;
      settingsNote = { note, stays };
    });
    return notes;
  };
  /** Known only once they can be read: nobody writes over those of a newer version. */
  const takeSettings = (record: ChatRecord) => {
    settings = decode<ChatSettings>(record.data);
    known(record);
  };
  /** As `giveWay`, for the settings. */
  const giveWaySettings = (): Promise<void> => {
    const looked = notes.then(async () => {
      const last = settingsNote;
      if (!last.stays) return;
      const there = settingsNoteIn((await storage.noted!(account)).get(account));
      if (encode(settingsNow(last.note, last.note, there)) === encode(last.note)) return;
      const kept = (await storage.heads(true)).find(({ chat }) => chat === account);
      changes = settingsNow(changes, last.note, there);
      settingsNote = { note: settingsNow(last.note, last.note, there), stays: true };
      if (kept && kept.revision > (revisions.get(place(account, account)) ?? 0)) takeSettings(kept);
      onSettings(settingsNew());
    }).catch(() => {});
    notes = looked;
    return looked;
  };
  /** Another tab may have changed later what this one noted, or have stored it: then that counts. */
  const giveWay = (id: string): Promise<void> => {
    const looked = notes.then(async () => {
      const mine = noted.get(id);
      if (!mine?.stays) return;
      const there = (await storage.noted!(id)).get(id);
      if (there === encode(mine.note)) return;
      const kept = (await storage.heads(true)).find(({ chat }) => chat === id);
      const [base, current] = [heads.get(id), find(id)];
      if (!kept || !base || !current) return;
      const stored = kept.revision > (revisions.get(place(id, id)) ?? 0) ? decode<Head>(kept.data) : base;
      const other = givenWay(mine.note, there, stored, headOf(current));
      if (!other) return;
      heads.set(id, stored);
      if (stored !== base) known(kept);
      update(id, (conversation) => ({ ...adopt(conversation, mergeHead(base, stored, headOf(conversation))), ...other.set }));
      noted.set(id, { note: other.note, stays: true });
    });
    notes = looked.catch(() => {});
    return looked.catch(() => {});
  };

  /** Repeats the task until it is done, so that what was deleted does not come back. It counts as unsaved until then. */
  const insist = (id: string, task: () => Promise<void>, attempts = 0) => enqueue(id, () => task().catch((error) => {
    setTimeout(() => { if (!signal.aborted) insist(id, task, attempts + 1); }, retryDelay(attempts));
    throw error;
  }));

  /** Runs after the writes before it. Who asked learns how it went. */
  const inTurn = <T>(task: () => Promise<T>): Promise<T> => {
    const result = writes.then(task);
    writes = result.then(() => {}, () => {});
    return result;
  };

  /** Another device put the chat into the bin. What was not saved is, once it is restored. */
  const noteBinned = async (id: string, error: unknown) => {
    if (!(error instanceof ChatError && error.kind === "binned")) throw error;
    const head = (await storage.heads()).find(({ chat }) => chat === id);
    // This device is still taking it out.
    if (head && !head.binnedUntil) throw error;
    update(id, (conversation) => ({ ...conversation, binnedUntil: head?.binnedUntil }));
  };

  /** Writes the next revision, merged with the stored one when that is news. Returns what is stored then. */
  const put = async <T>(chat: string, id: string, value: T, form: (value: T) => string, merge: (theirs: T, ours: T) => T, read: (data: string) => T = decode): Promise<T> => {
    // What another device stored is known once it is combined and written: if that fails, the next write must meet it again.
    for (let revision = revisions.get(place(chat, id)) ?? 0;;) {
      const record = { chat, id, revision: revision + 1, data: form(value) };
      try {
        await storage.write(record);
        known(record);
        return value;
      } catch (error) {
        if (!(error instanceof RevisionConflict)) throw error;
        const theirs = read(error.current.data);
        ({ revision } = error.current);
        value = merge(theirs, value);
        if (value !== theirs) continue;
        known(error.current);
        return value;
      }
    }
  };

  /** What is not stored yet. A reply is the service's to write until its run is over. */
  const changed = ({ messages: all, compactions = [] }: Conversation) => [...all, ...compactions].filter((message) => {
    const stored = storedMessages.get(message.id);
    // A summary is only ever written here as a copy, for a chat made from another.
    if (message.role === "assistant" && message.compaction && (stored || !isUsable(message))) return false;
    // Only a deletion empties one that is stored, as it takes along what belongs to it, and only bringing it back fills it again. The page hears of both a moment later.
    if (leaving.has(message.id)) return Boolean(message.erased);
    if (stored && Boolean(stored.erased) !== Boolean(message.erased)) return false;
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

  /** Deletes stored messages with all that belongs to them, and tells which, and whether anything else is stored in the chat. */
  const eraseStored = async (chat: string, messageId: string, following: boolean, state: number | undefined) => {
    const read = await storage.records([chat]);
    // What it does not know of would stay, and nobody would be told.
    if (read.partial?.has(chat)) throw read.failure ?? new Error("Something of this chat is missing.");
    const rest = read.filter(({ id }) => id !== chat).map((record) => ({ record, role: roleOf(record) }));
    const stored = rest.filter(({ role }) => role !== "document").map(({ record, role }) => ({ record, role, message: decodeMessage(record.data) }));
    const messages = stored.filter(({ record }) => isMessage(record)).map(({ message }) => message);
    const erased = following ? withFollowing(messages, messageId) : messages.filter(({ id }) => id === messageId);
    const ids = new Set(erased.map(({ id }) => id));
    const revisionOf = new Map(stored.map(({ record }) => [record.id, record.revision]));
    // Another version of a message has the same images.
    const used = new Set(messages.filter(({ id }) => !ids.has(id)).flatMap(imagesOf));
    const shells = erased.filter((message) => !message.erased).map((message): ChatRecord =>
      ({ chat, id: message.id, revision: revisionOf.get(message.id)! + 1, data: encodeMessage(shellOf(message)) }));
    const removed = erased.flatMap(imagesOf).filter((id) => !used.has(id));
    if (shells.length) {
      await storage.erase(chat, {
        state, messages: shells, images: removed,
        compactions: stored.filter(({ role, message }) => role === "compaction" && covers(messages, message, ids)).map(({ record }) => record.id),
      }).catch((error) => { throw error instanceof RevisionConflict ? new ChatError("conflict", "The chat was changed.") : error; });
    }
    shells.forEach(known);
    // An unsaved version of the message may still need them.
    for (const id of removed) images.delete(id);
    for (const message of erased) remember(shellOf(message));
    return { ids: [...ids], others: messages.some((message) => !message.erased && !ids.has(message.id)) || rest.some(({ record, role }) => role !== "compaction" && !isMessage(record)) };
  };

  /** One that was deleted here before this device knew of it at the service stays deleted. Any other may have been brought back. */
  const joined = (theirs: Message, ours: Message): Message => {
    return leaving.has(ours.id) ? ours : mergeMessage(theirs, ours);
  };

  const writeMessage = async (chat: string, message: Message) => {
    if (message.erased) {
      const record = { chat, id: message.id, revision: 1, data: encodeMessage(message) };
      try {
        await storage.write(record);
        known(record);
        return noteStored(message);
      } catch (error) {
        if (!(error instanceof RevisionConflict)) throw error;
      }
      // It had arrived.
      await storage.sync?.(chat);
      await eraseStored(chat, message.id, false, (await storage.heads()).find((head) => head.chat === chat)?.state);
      return;
    }
    await writeImages(chat, message);
    let stored: Message;
    try {
      stored = await put(chat, message.id, message, encodeMessage, mergeMessage, decodeMessage);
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

  /** The chat's summary, when it differs from the stored one. `told` is what another device just said of its reply. */
  const nextHead = (conversation: Conversation, told?: Pick<Head, "unfinished">): Head | undefined => {
    const base = heads.get(conversation.id);
    const head: Head = {
      ...base, ...headOf(conversation),
      unfinished: told ? told.unfinished : conversation.body ? base?.unfinished
        : conversation.messages.some((message) => message.role === "assistant" && message.run.state !== "over") || undefined,
    };
    return JSON.stringify(head) === JSON.stringify(base) ? undefined : head;
  };

  /** What another device stored about a chat. Whoever reads a version here goes on with it, whatever the other one shows. */
  const adopt = (current: Conversation, head: Head): Conversation => {
    const next = { ...current, ...headOf(head) };
    return current.id === shown() ? activePath(current).reduce(choose, next) : next;
  };

  /** Messages first, so a chat in the list always has them. */
  const writeAll = async (id: string) => {
    const conversation = find(id);
    if (!conversation) return;
    for (const message of changed(conversation)) await writeMessage(id, message);
    let told: Pick<Head, "unfinished"> | undefined;
    for (;;) {
      await giveWay(id);
      const current = find(id);
      // Deleted meanwhile.
      if (!current) return;
      const head = nextHead(current, told);
      if (!head) return;
      const record = { chat: id, id, revision: (revisions.get(place(id, id)) ?? 0) + 1, data: encode(head) };
      try {
        await storage.write(record);
        known(record);
        heads.set(id, head);
        return;
      } catch (error) {
        if (!(error instanceof RevisionConflict)) throw error;
        const base = heads.get(id);
        const theirs = decode<Head>(error.current.data);
        known(error.current);
        heads.set(id, theirs);
        told = mergeHead(base, theirs, head);
        update(id, (conversation) => adopt(conversation, mergeHead(base, theirs, headOf(conversation))));
      }
    }
  };

  const writeChat = async (id: string) => {
    await writeAll(id);
    note(id);
  };
  const save = (id: string) => {
    const conversation = find(id);
    if (!conversation || conversation.temporary || conversation.binnedUntil || !(conversation.body || conversation.messages.length)) return;
    // Not after the writes before it: the app may end until then.
    note(id);
    enqueue(id, () => writeChat(id).catch((error) => noteBinned(id, error)).catch(async (error) => {
      await notes;
      const now = find(id);
      // What waits here for a connection is not lost.
      if (!(error instanceof ChatError && error.kind === "network" && noted.get(id)?.stays) || (now && changed(now).length)) throw error;
    }));
  };

  /** Stores what was changed in the settings, and `more`. */
  const putSettings = async (more?: Partial<ChatSettings>) => {
    for (;;) {
      // Before anything is noted again: another tab may have stored it, or have changed it since.
      await giveWaySettings();
      const sent = changes;
      const value = { ...withSettings(settings, sent), ...more };
      const record = { chat: account, id: account, revision: (revisions.get(place(account, account)) ?? 0) + 1, data: encode(value) };
      try {
        // `more` always: another device may have changed what is the same here.
        if (more || !same(value, settings)) {
          await storage.write(record);
          takeSettings(record);
        }
        // But for what was changed since.
        changes = settingsNow(changes, sent, {});
        await noteSettings();
        onSettings(settingsNew());
        return;
      } catch (error) {
        if (!(error instanceof RevisionConflict)) throw error;
        takeSettings(error.current);
        onSettings(settingsNew());
      }
    }
  };
  let retry: ReturnType<typeof setTimeout> | undefined;
  const saveSettings = (attempts = 0) => {
    clearTimeout(retry);
    enqueue(account, () => putSettings().catch((error) => {
      clearTimeout(retry);
      retry = setTimeout(() => { if (!signal.aborted) saveSettings(attempts + 1); }, retryDelay(attempts));
      // What waits here for a connection is not lost.
      if (!(error instanceof ChatError && error.kind === "network" && settingsNote.stays)) throw error;
    }));
  };

  const beforeRemoval = (id: string, scheduled = false) => {
    // A durable queue records offline actions first and writes the receipt at delivery.
    if (storage.deliver && !scheduled) return;
    const head = heads.get(id);
    if (offered.oldChats && head?.imported?.from === "RedPill") return rememberRemoval(storage, { ...head, id, messages: [] });
  };

  /** Every chat, and apart from them what may be one: it cannot be read, or is of a kind that this version does not know. */
  const chatHeads = async (here?: boolean) => {
    const chats: ChatHead[] = [];
    const unknown: ChatHead[] = [];
    for (const head of await storage.heads(here)) {
      if (head.chat === account || head.waits) continue;
      try {
        const stored = decode<Head | StoredProject | StoredComputer>(head.data);
        if (isChat(stored)) chats.push(head);
        else if (!isProject(stored) && !isComputer(stored) && !isImport(stored)) unknown.push(head);
      } catch {
        // One that is in the list is a chat.
        (heads.has(head.chat) ? chats : unknown).push(head);
      }
    }
    return { chats, unknown };
  };

  /**
   * Does it to every chat there is now, one after another: first to the `known` ones, whose writes may be
   * under way, and to all that this device has, without waiting for anybody. What may be something else than
   * a chat is left alone, as the user was not asked for it. `left`: those of the chats that are left when one
   * fails. `unknown`: what was left alone.
   */
  const eachChat = (known: readonly string[], task: (chat: string, after: Promise<unknown>) => Promise<unknown>, wanted: (head: ChatHead) => boolean = () => true) => {
    const before = writes;
    const left = new Set([...known, ...heads.keys()]);
    // Asked for now: what another device adds later was not meant.
    const all = chatHeads();
    all.catch(() => {});
    const done = new Set<string>();
    const each = async (chats: readonly string[]) => {
      for (const chat of chats) {
        if (!done.has(chat)) await task(chat, before);
        done.add(chat);
        left.delete(chat);
      }
    };
    const those = (found: readonly ChatHead[]) => {
      for (const head of found) if (!wanted(head)) left.delete(head.chat);
      return found.filter(wanted).map(({ chat }) => chat);
    };
    const ended = (async () => {
      await each(known);
      await each(those((await chatHeads(true)).chats));
      const { chats, unknown } = await all;
      await each(those(chats));
      return { unknown: unknown.some(wanted) };
    })().catch(() => ({ left, unknown: false }));
    writes = ended.then(() => {});
    return ended;
  };

  /** The same, once the service has done it too: with none left here, it still may not have. What is saved meanwhile does not wait for that. */
  const eachDelivered = async (each: ReturnType<typeof eachChat>): Promise<Done> => {
    const done = await each;
    if ("left" in done) return done;
    return await storage.delivered?.().then(() => done, () => ({ left: new Set<string>(), unknown: done.unknown })) ?? done;
  };

  /** By what `sync` brought: another device may have written in a chat, and what this one had would delete it too early. */
  const setDates = async (days: number | undefined, now: number) => {
    const dates = (await storage.heads(true)).filter(({ chat, waits }) => chat !== account && !waits).flatMap(({ chat, state, data, deleteAt }): DeleteDate[] => {
      let head: Head;
      try {
        head = decode<Head>(data);
        if (!isChat(head)) return [];
      } catch {
        // Nobody knows how old it is.
        return !days && deleteAt ? [{ chat, deleteAt: null, state }] : [];
      }
      return dateFits({ ...head, deleteAt }, days, now) ? [] : [{ chat, deleteAt: deleteDate(head, days, now), state }];
    });
    if (!dates.length) return;
    if (offered.oldChats) for (const { chat, deleteAt } of dates) if (deleteAt) await beforeRemoval(chat, true);
    for (const { chat, deleteAt } of await storage.setDeleteDates(dates)) update(chat, (conversation) => ({ ...conversation, deleteAt: deleteAt ?? undefined }));
  };

  /** A message as it is stored, with its images. It counts as known only once it is `taken` with all that was read beside it: who changes the chat then writes over that revision. */
  const open = async (record: ChatRecord): Promise<{ record: ChatRecord; message: Message }> => {
    const message = decodeMessage(record.data);
    const parts = await Promise.all(message.parts.map(async (part) => {
      if (part.type !== "image") return part;
      // One that is gone leaves its place, and the chat goes on.
      return { ...part, dataUrl: await storage.readBlob(record.chat, part.id) ?? "" };
    }));
    return { record, message: { ...message, parts } };
  };
  const taken = (opened: readonly Awaited<ReturnType<typeof open>>[]): Message[] => opened.map(({ record, message }) => {
    known(record);
    noteStored(message);
    for (const part of message.parts) if (part.type === "image") images.add(part.id);
    return message;
  });

  /** The note of a newer version is left alone. */
  const noteOver = (head: Head, own: string) => { try { return withNote(head, own); } catch { return undefined; } };
  const listed = ({ chat, binnedUntil, deleteAt, state }: ChatHead, head: Head): Conversation =>
    ({ id: chat, ...headOf(head), binnedUntil, deleteAt, state, messages: [], body: "absent" });
  /** `ChatHead.epoch` of what is known of each chat. */
  const epochs = new Map<string, number | undefined>();
  /** The state of each chat that the service told of last. */
  const states = new Map<string, number | undefined>();
  /** All of the chat is on the screen as it is in that state, or the chat says what is missing. Until then a deletion names the one before, and is refused. */
  const showState = (chat: string) => { if (find(chat)?.state !== states.get(chat)) update(chat, (current) => ({ ...current, state: states.get(chat) })); };
  const projectOf = (id: string, { kind: _, ...project }: StoredProject): Project => ({ id, ...project });

  /** Opens each of these that can be. `missing`: why it could not be done with all. */
  const openEach = async (records: readonly ChatRecord[], summaries = true) => {
    let missing: unknown;
    const opened = await Promise.all(records.map(async (record) => {
      try {
        if (record.id === record.chat) return undefined;
        const role = roleOf(record);
        if (isMessage(record) || (summaries && role === "compaction")) return await open(record);
        // Something that a later version stores beside messages is there, and not shown.
        if (role !== "compaction" && role !== "document") throw new NewerVersion();
        return undefined;
      } catch (error) {
        if (!(missing instanceof NewerVersion)) missing = error;
        return undefined;
      }
    }));
    return { opened: opened.filter((one) => one !== undefined), missing };
  };

  /** Adds the messages that another device wrote to a chat whose messages are here. Throws, with all that could be read added, when that was not all. */
  const takeMessages = async (id: string) => {
    const conversation = find(id);
    if (!conversation) return;
    // Its messages are read when it is opened.
    if (conversation.body) return showState(id);
    const all = [...conversation.messages, ...conversation.compactions ?? []];
    // Whoever follows a run also takes over what is stored at its end.
    const writing = new Set(all.flatMap((message) => message.role === "assistant" && message.run.state !== "over" ? message.id : []));
    // One that is not here any more, as when a file of the copy was lost before the chat was opened again, is as good as new.
    const here = new Set(all.map((message) => message.id));
    const revisionOf = (record: string) => record === id || here.has(record) ? revisions.get(place(id, record)) ?? 0 : 0;
    const read = await storage.records([id], revisionOf);
    const newer = read.filter((record) => record.id !== id && (!record.data || record.revision > revisionOf(record.id)) && !writing.has(record.id));
    const { opened, missing = read.partial?.has(id) ? read.failure ?? new Error("Something of this chat is missing.") : undefined } = await openEach(newer);
    if (missing) {
      addMessages(id, opened);
      // What does not pass by itself the chat says, and then it can be deleted as it is.
      if (!(missing instanceof ChatError)) {
        // Before the state: a question that is asked right then is about what the user is told.
        update(id, (current) => ({ ...current, behind: missing instanceof NewerVersion ? "newer" : "damaged" }));
        showState(id);
      }
      throw missing;
    }
    if (!opened.length) return showState(id);
    if (id !== shown() && !writing.size && !changed(conversation).length && !conversation.messages.some((message) => leaving.has(message.id))) {
      // Read when it is opened.
      update(id, (current) => ({ ...current, messages: [], compactions: undefined, body: "absent" }));
    } else addMessages(id, opened);
    showState(id);
  };
  const addMessages = (id: string, opened: readonly Awaited<ReturnType<typeof open>>[]) => {
    if (!opened.length) return;
    const found = new Map(opened.map(({ message }) => [message.id, message]));
    update(id, (current) => {
      const erased = new Set([...found.values()].flatMap((message) => message.erased ? message.id : []));
      const { messages, compactions = [], ...rest } = eraseFrom(current, erased);
      const here = [...messages, ...compactions];
      const merged = inOrder([
        ...here.map((message) => { const theirs = found.get(message.id); return theirs ? joined(theirs, message) : message; }),
        ...[...found.values()].filter((message) => !here.some((ours) => ours.id === message.id)),
      ]);
      return { ...rest, messages: merged.filter((message) => !isCompaction(message)), compactions: merged.filter(isCompaction) };
    });
    taken(opened);
  };

  /** Takes over what the service has of a chat in the list beside its messages. Throws when it cannot be read: then the chat is behind until it can. */
  const takeHead = (head: ChatHead) => {
    const { chat, binnedUntil, deleteAt, state } = head;
    states.set(chat, state);
    const base = heads.get(chat);
    const isNew = head.revision > (revisions.get(place(chat, chat)) ?? 0);
    staleHeads.add(chat);
    const stored = isNew || !base ? decode<Head>(head.data) : base;
    staleHeads.delete(chat);
    if (isNew) heads.set(chat, stored);
    known(head);
    const here = find(chat);
    if (isNew || here?.binnedUntil !== binnedUntil || here?.deleteAt !== deleteAt) {
      update(chat, (current) => ({ ...(isNew ? adopt(current, mergeHead(base, stored, headOf(current))) : current), binnedUntil, deleteAt }));
    }
  };
  const dropComputer = async (id: string) => {
    // The question is whether the computer goes, whatever a reply puts on it meanwhile.
    await storage.remove({ chat: id, any: true }, undefined, COMPUTER).catch(async (error) => {
      // This page goes on trying.
      if (!await storage.removing?.(COMPUTER)) throw error;
    });
    computers.delete(id);
  };
  /** Tries again with the head of a chat that could not be read before. */
  const retryHead = async (chat: string) => {
    if (!staleHeads.has(chat)) return;
    const head = (await storage.heads()).find((one) => one.chat === chat);
    if (head) takeHead(head);
  };

  return {
    /** Adds what other devices wrote to a chat whose messages are here. Rejects when not all of it can be read: what can be is there then. */
    catchUp: (id: string) => inTurn(async () => {
      await retryHead(id);
      await takeMessages(id);
    }),

    /** Everything that the service has, as if all of it was news. After `sync`. */
    async all(): Promise<HeadChange[] & { partial?: true }> {
      const now = await storage.heads();
      const there = new Set(now.map(({ chat }) => chat));
      const gone = [heads, projects, computers, others, unreadable].flatMap((here) => [...here.keys()]).filter((chat) => !there.has(chat));
      // From a list that is not whole nobody can tell what is gone.
      if (now.partial) return Object.assign(now.map((head): HeadChange => ({ chat: head.chat, head })), { partial: true as const });
      return [...now.map((head) => ({ chat: head.chat, head })), ...gone.map((chat) => ({ chat }))];
    },

    /** Those of these that are chats in the list, as far as this version can tell. */
    chatsIn: (changes: readonly HeadChange[]): string[] => changes.flatMap(({ chat, head }) => {
      try {
        return head && !head.waits && chat !== account && isChat(decode<Head | StoredProject | StoredComputer>(head.data)) ? chat : [];
      } catch {
        return [];
      }
    }),

    /** How many chats were deleted here that the service still has. */
    waiting: async () => (await storage.heads(true)).filter(({ waits }) => waits).length,

    /** How many entries there are of which this version knows nothing but that they are there. */
    others: () => others.size,

    /** Whether the chat is stored at all. */
    isStored: (id: string) => heads.has(id),
    storedChoice: (id: string, parent: string) => heads.get(id)?.chosen[parent],

    /** Whether something that was written in the chat is not stored yet. */
    unsaved: (id: string) => { const conversation = find(id); return Boolean(conversation && changed(conversation).length); },

    /** Takes over what changed at the service, in the chats that are here too. */
    take: (changes: readonly HeadChange[]) => inTurn(async (): Promise<News> => {
      const news: News = { added: [], projects: [], gone: [], hidden: [], back: [], unreadable: 0, late: [] };
      for (const { chat, head, lost, back } of changes) {
        const replaced = head && epochs.has(chat) && epochs.get(chat) !== head.epoch;
        if (head) epochs.set(chat, head.epoch);
        if (replaced) for (const key of [...revisions.keys()]) if (key.startsWith(place(chat, ""))) revisions.delete(key);
        if (back) news.back.push(chat);
        unreadable.delete(chat);
        if (!head || head.waits) {
          computers.delete(chat);
          staleHeads.delete(chat);
          others.delete(chat);
          heads.delete(chat);
          projects.delete(chat);
          (lost || head ? news.hidden : news.gone).push(chat);
          continue;
        }
        try {
          const isNew = head.revision > (revisions.get(place(chat, chat)) ?? 0);
          if (chat === account) {
            if (isNew) takeSettings(head);
            news.settings = settings;
            continue;
          }
          const stored = decode<Head | StoredProject | StoredComputer>(head.data);
          // What was deleted and is brought back has the revision it had.
          const isBack = (head.state ?? 0) > (states.get(chat) ?? 0);
          states.set(chat, head.state);
          if (isImport(stored)) continue;
          if (isComputer(stored)) {
            if (isNew || (isBack && !computers.has(chat))) computers.set(chat, stored);
            known(head);
            continue;
          }
          if (isProject(stored)) {
            if (isNew || (isBack && !projects.has(chat))) projects.set(chat, stored);
            known(head);
            news.projects.push(projectOf(chat, projects.get(chat)!));
            continue;
          }
          if (!isChat(stored)) {
            others.add(chat);
            continue;
          }
          // One that was to be deleted here, and is back, is in no list.
          if (!heads.has(chat) || !find(chat)) {
            heads.set(chat, stored);
            known(head);
            // The user may have changed it here before this device lost sight of it.
            const own = (await storage.noted?.(chat).catch(() => undefined))?.get(chat);
            const ours = own ? noteOver(stored, own) : undefined;
            if (ours) noted.set(chat, { note: ours.note, stays: true });
            news.added.push(listed(head, ours?.head ?? stored));
            continue;
          }
          if (replaced) {
            heads.set(chat, stored);
            staleHeads.delete(chat);
            known(head);
            // What is not stored yet stays in view.
            const isWritten = changed(find(chat)!).length > 0;
            states.set(chat, head.state);
            update(chat, (current) => ({ ...current, ...headOf(stored), binnedUntil: head.binnedUntil, deleteAt: head.deleteAt, ...!isWritten && { state: head.state, messages: [], compactions: undefined, body: "absent" as const, behind: undefined } }));
            if (!isWritten) continue;
          }
          takeHead(head);
          await takeMessages(chat);
        } catch {
          if (chat === account) news.settingsUnreadable = true;
          // What this version cannot read stays as it is here, and nothing goes on top of it.
          else if (heads.has(chat)) {
            if (head.revision > (revisions.get(place(chat, chat)) ?? 0)) staleHeads.add(chat);
            news.late.push(chat);
          }
          else if (!head.binnedUntil) unreadable.add(chat);
        }
      }
      news.unreadable = unreadable.size;
      // With what was changed here while the rest was read.
      if (news.settings) news.settings = settingsNew();
      return news;
    }),

    /** The list and the settings, as this device has them from before if it does: `take` brings what is newer. No message is read. */
    async load() {
      const conversations: Conversation[] = [];
      const unfinished: string[] = [];
      const found: Project[] = [];
      unreadable.clear();
      let settingsUnreadable: boolean | undefined;
      const here = await storage.heads(true);
      // One that does not open may need what the service has: after a change of the account key every chat does.
      // Without a chat there may still be settings that wait here.
      const isKnown = here.length > 0 || Boolean((await storage.noted?.(account).catch(() => undefined))?.size);
      const stored = isKnown && here.every(({ data }) => data) ? here : await storage.heads();
      const notesAside = await storage.asideNotes?.().catch(() => 0) || undefined;
      const waits = await storage.noted?.().catch(() => undefined);
      try {
        const own = settingsNoteIn(waits?.get(account));
        settingsNote = { note: own, stays: Object.keys(own).length > 0 };
        changes = bothNotes(own, changes);
      } catch {
        // The note of a newer version is left alone.
      }
      for (const record of stored) {
        if (record.waits) continue;
        states.set(record.chat, record.state);
        epochs.set(record.chat, record.epoch);
        try {
          if (record.chat === account) {
            takeSettings(record);
            continue;
          }
          known(record);
          const head = decode<Head | StoredProject | StoredComputer>(record.data);
          if (isImport(head)) continue;
          if (isComputer(head)) {
            computers.set(record.chat, head);
            continue;
          }
          if (isProject(head)) {
            projects.set(record.chat, head);
            found.push(projectOf(record.chat, head));
            continue;
          }
          if (!isChat(head)) {
            others.add(record.chat);
            continue;
          }
          heads.set(record.chat, head);
          const own = waits?.get(record.chat);
          const ours = own ? noteOver(head, own) : undefined;
          if (ours) noted.set(record.chat, { note: ours.note, stays: true });
          conversations.push(listed(record, ours?.head ?? head));
          if (head.unfinished) unfinished.push(record.chat);
        } catch {
          if (record.chat === account) settingsUnreadable = true;
          else if (!record.binnedUntil) unreadable.add(record.chat);
        }
      }
      return { conversations, projects: found, unfinished, settings: settingsNew(), settingsUnreadable, notesAside, unreadable: unreadable.size };
    },

    /** The messages of each chat with their images, oldest first, and the summaries of them: all that can be read. In place of those of a chat of which nothing can be is why. `here`: as this device has them. `aside`: for a copy, and not for the chats that are here. */
    async messages(chats: readonly string[], here?: boolean, aside?: boolean): Promise<Map<string, ReadChat>> {
      const read = await storage.records(chats, undefined, here);
      const records = byChat(read);
      return new Map(await Promise.all(chats.map(async (chat): Promise<[string, ReadChat]> => {
        const { opened, missing = read.partial?.has(chat) ? read.failure ?? new Error("Something of this chat is missing.") : undefined } = await openEach(records.get(chat) ?? []);
        const why = here ? missing : missing ?? await retryHead(chat).then(() => undefined, (error: unknown) => error);
        // A chat in the list has messages: one that seems to have none was not read whole.
        if (!opened.length) return [chat, whyUnread(why)];
        const found = inOrder(aside ? opened.map(({ message }) => message) : taken(opened));
        return [chat, { messages: found.filter((message) => !isCompaction(message)), compactions: found.filter(isCompaction), missing: why }];
      })));
    },

    /** What is written in these chats, for a search: the messages without their images, as far as they can be read. `missing`: of how many chats that was not all. */
    async texts(chats: readonly string[]): Promise<{ texts: Map<string, Message[]>; missing: number }> {
      const read = await storage.records(chats);
      const records = byChat(read);
      const missing = new Set(read.partial);
      const texts = new Map(chats.map((chat) => [chat, inOrder((records.get(chat) ?? []).flatMap((record) => {
        try {
          return record.id !== chat && isMessage(record) ? decodeMessage(record.data) : [];
        } catch {
          missing.add(chat);
          return [];
        }
      }))]));
      return { texts, missing: missing.size };
    },

    /** One message as it is stored now. */
    async message(chat: string, id: string): Promise<Message | undefined> {
      const record = await storage.record(chat, id);
      return record && taken([await open(record)])[0];
    },

    /**
     * Starts the run of a reply, which stores the chat's unsaved records in the
     * same step. `send` tells whether it did. What it did not store is saved on its own.
     */
    start<T extends { created: boolean }>(id: string, replyId: string, send: (store: Omit<TurnStore, "deleteAt">) => Promise<T>): Promise<T> {
      const started = writes.then(async () => {
        await giveWay(id);
        const conversation = find(id);
        const reply = conversation?.messages.find((message) => message.id === replyId);
        if (!conversation || !reply?.parentId) throw new ChatError("interrupted", "The chat was deleted.");
        // A plain write at the start of a turn would leave the images and summaries behind.
        const pending = changed(conversation);
        for (const message of pending) if (message.erased) await writeMessage(id, message);
        const unsent = pending.filter((message) => !message.erased);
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

    /**
     * Starts the run of a compaction. When one of the messages it covers was
     * deleted on another device, it is a `conflict`, and the chat is as it should be.
     */
    compact: <T>(id: string, { id: compactionId, parentId, createdAt }: AssistantMessage, covered: readonly Message[], send: (store: TurnStore) => Promise<T>) => inTurn(async () => {
      const readTo = await storage.readTo(id);
      const erased = (await storage.records([id])).filter((record) => record.id !== id && isMessage(record) && decodeMessage(record.data).erased);
      const gone = new Set(erased.map((record) => record.id));
      if (covered.some((message) => !message.erased && gone.has(message.id))) {
        erased.forEach(known);
        for (const { data } of erased) remember(decodeMessage(data));
        update(id, (conversation) => eraseFrom(conversation, gone));
        throw new ChatError("conflict", "A message was deleted.");
      }
      return send({ chat: id, readTo, records: [], reply: { id: compactionId, parentId: parentId!, createdAt, baseRevision: 0 } });
    }),

    /** The only way a chat reaches storage: a temporary or empty one never does. */
    save,

    /** Tries again what waits here for a connection, or was left when the app ended. */
    saveNoted() {
      for (const id of noted.keys()) save(id);
      if (Object.keys(changes).length) saveSettings();
    },

    /** Stores a chat that is not here yet, beside other writes. What was written of one that fails is removed. */
    async add(conversation: Conversation) {
      const { id, messages } = conversation;
      const records = recordsOf(conversation);
      try {
        for (const { parts } of messages) for (const part of parts) if (part.type === "image") await storage.writeBlob(id, part.id, part.dataUrl);
        // The one that describes the chat is last: without it nobody finds the chat.
        for (const record of records) await storage.write(record);
      } catch (error) {
        // Nobody has seen it yet.
        await storage.remove({ chat: id, any: true }).catch(() => {});
        throw error;
      }
      known(records.at(-1)!);
      heads.set(id, headOf(conversation));
    },

    /** A reviewed addition is conditional on the original settings revision and is confirmed by reading it back. */
    importSettings: (before: ChatSettings, change: Partial<ChatSettings>) => inTurn(async () => {
      await giveWaySettings();
      if (!same(before, settingsNew()) || Object.keys(changes).length) return false;
      const data = encode({ ...settings, ...change });
      const revision = (revisions.get(place(account, account)) ?? 0) + 1;
      await storage.write({ chat: account, id: account, revision, data });
      const read = storage.stored ? (await storage.stored(account)).find((one) => one.id === account) : await storage.record(account, account);
      if (read?.data !== data) return false;
      takeSettings(read);
      onSettings(settingsNew());
      return true;
    }),

    /** The list of memories before this change supplies the base for a merge. */
    saveSettings(change: Partial<ChatSettings>, before: readonly Memory[] = []) {
      changes = withChange(changes, change, before, Date.now());
      void noteSettings();
      saveSettings();
    },

    /** Gives every chat its date first, then stores the setting. */
    autoDelete: (days: number | undefined, now: number) => inTurn(async () => {
      await storage.sync?.();
      await setDates(days, now);
      await putSettings({ autoDeleteDays: days });
    }),

    /** Gives every chat the date that the setting asks for, as it is stored now: what this device had may be switched off since. */
    renewDates: (now: number) => inTurn(async () => {
      await storage.sync?.();
      const stored = (await storage.heads(true)).find(({ chat }) => chat === account);
      if (stored) await setDates(decode<ChatSettings>(stored.data).autoDeleteDays, now);
    }),

    /**
     * Deletes a message, with all that follow it if asked, wherever they are stored. Rejects with `conflict`
     * when the chat is not in this `state` any more, which is the one that the user saw. Tells which went,
     * and whether anything else is stored in the chat.
     */
    erase: (chat: string, messageId: string, following: boolean, state: number | undefined, local: readonly string[]) => inTurn(async () => {
      let offline = false;
      try {
        await storage.sync?.(chat);
      } catch (error) {
        // Without a connection only what never arrived can go. If it did, the empty place is written over it later.
        if (!(error instanceof ChatError && error.kind === "network") || local.some((id) => storedMessages.has(id))) throw error;
        offline = true;
      }
      // A new request is limited to what was shown, even if this chat had no state yet.
      const result = offline ? { ids: [], others: true } : await eraseStored(chat, messageId, following, state ?? 0);
      for (const id of local) if (!storedMessages.has(id)) leaving.add(id);
      return result;
    }),

    /** The chat is back in the list when this fails. Tells whether it is in the bin. */
    bin(id: string): Promise<boolean> {
      const after = writes;
      const noted = beforeRemoval(id);
      const binned = (noted ? noted.then(() => storage.bin(id, after)) : storage.bin(id, after)).then((binnedUntil) => {
        // Unless it was taken out again meanwhile.
        update(id, (conversation) => conversation.binnedUntil ? { ...conversation, binnedUntil } : conversation);
      }, (error) => {
        update(id, (conversation) => ({ ...conversation, binnedUntil: undefined }));
        throw error;
      });
      enqueue(id, () => binned);
      return binned.then(() => true, () => false);
    },

    /** Tells whether the chat is out of the bin, or `gone` for good. */
    restore(id: string): Promise<"restored" | "gone" | "failed"> {
      return storage.restore(id).then(() => "restored", (error) => error instanceof ChatError && error.kind === "notFound" ? "gone" : "failed");
    },

    /** Brings the list here to what the service has. Tells whether it could be asked. */
    sync: async (chat?: string) => {
      try {
        await storage.sync?.(chat);
        return true;
      } catch {
        return false;
      }
    },

    /** Puts every chat into the bin. */
    binAll: (known: readonly string[]) => eachDelivered(eachChat(known, async (chat, after) => {
      if (offered.oldChats) await beforeRemoval(chat);
      const binnedUntil = await storage.bin(chat, after);
      update(chat, (conversation) => ({ ...conversation, binnedUntil }));
    }, ({ binnedUntil }) => !binnedUntil)),

    /** Whether there is anything, in the bin or anywhere, that this version does not know and that may be a chat. */
    hasUnknown: async (binned: boolean) => (await chatHeads(true)).unknown.some(({ binnedUntil }) => !binned || binnedUntil),

    /** Deletes these chats, each if it still is as it was shown. `left`: those that are not, or could not be. */
    async removeEach(all: readonly Shown[]): Promise<ReadonlySet<string> | undefined> {
      const before = writes;
      const left = new Set(all.map(({ chat }) => chat));
      const ended = (async () => {
        for (const one of all) {
          if (offered.oldChats) await beforeRemoval(one.chat);
          await storage.remove(one, before);
          left.delete(one.chat);
          // Nothing of it is to be saved any more.
          unsaved.delete(one.chat);
        }
      })().catch(() => {});
      writes = ended.then(() => onUnsaved(unsaved.size > 0));
      await ended;
      // It was noted here. With none left the service still may not have done it.
      const back = await storage.delivered?.().catch(() => undefined);
      if (storage.delivered && !back) return left;
      for (const { chat } of all) if (back?.has(chat)) left.add(chat);
      return left.size ? left : undefined;
    },

    /** The state that a project, or what else is no chat, was told of last. */
    stateOf: (id: string) => states.get(id),

    /** Deletes a chat, or a project with its files, if it still is as it was shown: without that, as it was told of last. Resolves once it is done, or noted. */
    remove(id: string, as: Shown = { chat: id, state: states.get(id) }): Promise<void> {
      const after = writes;
      const remove = () => {
        const noted = beforeRemoval(id);
        return noted ? noted.then(() => storage.remove(as, after)) : storage.remove(as, after);
      };
      let first: Promise<void> | undefined = remove();
      first.catch(() => {});
      return new Promise((resolve) => insist(id, async () => {
        const removed = first ?? remove();
        first = undefined;
        await removed;
        resolve();
      }));
    },

    /** Whether the service has the message as it was, also again. */
    isThere(id: string) { const stored = storedMessages.get(id); return !!stored && !stored.erased && !leaving.has(id); },

    /** What can be brought back, by chat: whole ones by their title, and messages that were erased or that another reply took the place of. */
    async removed(): Promise<RemovedList> {
      const { chats, messages, evicted } = await storage.removed!();
      const entries = chats.flatMap(({ chat, at, head }): RemovedEntry[] => {
        if (head === undefined) return [];
        try {
          const entry = decode<Head | StoredProject | StoredComputer>(head);
          if (isImport(entry)) return [];
          if (isComputer(entry)) return holds(entry) ? [{ chat, at, kind: "computer" }] : [];
          return [isProject(entry) ? { chat, at, kind: "project", title: entry.name } : { chat, at, kind: "chat", title: entry.title }];
        } catch {
          // It is there, whatever it is.
          return [{ chat, at, title: undefined }];
        }
      });
      const seen = new Set<string>();
      // As they are stored now: most of these chats are not open.
      const present = new Map((messages.length ? await storage.records([...new Set(messages.map(({ chat }) => chat))]) : []).map((record) => [place(record.chat, record.id), record]));
      for (const record of messages) {
        try {
          if (documentIn(record)) continue;
          const message = decodeMessage(record.data);
          const stored = present.get(place(record.chat, record.id));
          const now = stored && decodeMessage(stored.data);
          const text = wordsOf(message);
          const key = JSON.stringify([message.id, text]);
          // A revision that reads as the message does now is not missing, nor one that is listed already.
          if (message.erased || !(text || attachmentsOf(message).length || filesGivenIn(message).length) || (now && !now.erased && wordsOf(now) === text) || seen.has(key)) continue;
          seen.add(key);
          entries.push({ chat: record.chat, at: record.at, title: find(record.chat)?.title, message: { id: message.id, text, by: message.role, data: record.data, images: imagesOf(message) } });
        } catch {
          // Of a newer version, which can bring it back.
        }
      }
      return { entries: entries.sort((a, b) => b.at - a.at), evicted };
    },

    /** Brings back one of these: a chat with all it held, or a message in its place. What took that place can be brought back then, and so can the computer that was there, as there is only one. */
    bringBack: ({ chat, kind, message }: RemovedEntry) => inTurn(async () => {
      if (!message) {
        await storage.bringBack!(chat);
        if (kind === "computer") for (const id of [...computers.keys()]) if (id !== chat) await dropComputer(id);
        return;
      }
      // With its last message a chat goes into the bin, where nothing is written.
      if (find(chat)?.binnedUntil) await storage.restore(chat);
      // One that had to go already is missing in its place.
      if (message.images.length) await storage.bringBack!(chat, message.images);
      await storage.sync?.(chat);
      const now = await storage.record(chat, message.id);
      if (!now) throw new ChatError("notFound", "The message is gone.");
      const earlier = decodeMessage(message.data);
      // No run goes on with it any more.
      const data = earlier.role === "assistant" && earlier.run.state !== "over"
        ? encodeMessage({ ...earlier, status: "interrupted", run: { ...earlier.run, state: "over" } }) : message.data;
      await storage.write({ chat, id: message.id, revision: now.revision + 1, data });
    }),

    /** Stores a project, or the changes made to `seen`, with the texts of the files that are new. The files are there before the project names them. */
    saveProject: ({ id, ...project }: Project, texts: ReadonlyMap<string, string>, seen?: Project) => inTurn(async () => {
      const ours: StoredProject = { ...project, kind: "project" };
      const on = (theirs: StoredProject) => mergeProject(seen ? { ...seen, kind: "project" } : ours, theirs, ours);
      const before = projects.get(id) ?? ours;
      for (const [file, text] of texts) await storage.writeBlob(id, file, text);
      const stored = await put(id, id, on(before), encode, on);
      projects.set(id, stored);
      const gone = before.files.filter((file) => !stored.files.some((kept) => kept.id === file.id));
      // What stays behind only takes room.
      for (const file of gone) await storage.removeBlob(id, file.id).catch(() => {});
      return projectOf(id, stored);
    }),

    async projectFile(project: string, file: string): Promise<string> {
      const text = await storage.readBlob(project, file);
      if (text === undefined) throw new ChatError("notFound", "A file of the project is missing.");
      return text;
    },

    /** What is stored of the user's computer, if anything is: a reply that never used it leaves an entry with nothing in it. */
    computer(): SavedComputer | undefined {
      const all = [...computers.values()];
      const files = firstComputer(computers)?.[1].files;
      if (!files && !all.some(({ pending }) => pending?.length)) return undefined;
      return { files: files && { size: files.size, savedAt: files.savedAt } };
    },

    /** Where the files of the user's computer are stored, once there is a place. */
    computerPlace: () => firstComputer(computers)?.[0],
    /** Makes that place if there is none, beside all other writes: a message waits for it only briefly. */
    makeComputer: (): Promise<void> => making ??= (async () => {
      if (computers.size) return;
      const id = newId();
      computers.set(id, await put(id, id, { kind: "computer" }, encode, (stored) => stored));
    })().finally(() => { making = undefined; }),
    /** Removes the attached files that an earlier version stored with the computer. What fails is done the next time. */
    async removeUploads() {
      for (const [id, { uploads }] of computers) {
        if (!uploads?.length) continue;
        for (const { blob } of uploads) await storage.removeBlob(id, blob);
        const without = ({ uploads: _, ...stored }: StoredComputer): StoredComputer => stored;
        computers.set(id, await put(id, id, without(computers.get(id)!), encode, without));
      }
    },
    sendRunFile: storage.sendRunFile,

    /** Asks the service for the settings as they are now. Rejects when that is not possible, or this version cannot read them. */
    async hearSettings() {
      const record = await storage.record(account, account);
      if (record && record.revision > (revisions.get(place(account, account)) ?? 0)) takeSettings(record);
      onSettings(settingsNew());
    },

    /** Deletes the computer with all its files. Tells how that waits, unless the service has done it. */
    async removeComputer(): Promise<RemovalWaits | undefined> {
      await making?.catch(() => {});
      await inTurn(async () => {
        for (const id of [...computers.keys()]) await dropComputer(id);
      });
      return storage.removing?.(COMPUTER, true);
    },

    /** How the deletion of a computer waits that the service has not done yet. */
    computerWaits: async () => storage.removing?.(COMPUTER),

    /** A file that a model gave in a chat. */
    async givenFile(chat: string, blob: string): Promise<Bytes> {
      const content = await storage.readFile?.(chat, blob);
      if (!content) throw new ChatError("notFound", "The file is missing.");
      return content;
    },

    /** Whether a change in the list or in the settings may not be stored yet. */
    waits: () => noted.size > 0 || Object.keys(changes).length > 0,

    /** Resolves when everything changed so far is saved. */
    saved: () => writes.then(() => notes).then(() => {}),
  };
}

export interface DocumentRecord {
  chat: string;
  revision: number;
  value: StoredDocument;
}

/** A shell is never an editable base. Only restore may replace it. */
export type DeletedDocument = Omit<DocumentRecord, "revision"> & { shell: number };

/** Documents have their own list and deletion history. A stale list grants no right to restore over a later shell. */
export function documentRecords(storage: ChatStorage, writable: () => boolean) {
  const list = async (chat: string, latest = false) => {
    const read = await storage.records([chat]);
    if (latest && (read.failure || read.partial?.has(chat))) throw read.failure ?? new Error("Incomplete chat.");
    return read.flatMap((record): DocumentRecord[] => {
      const value = record.id !== chat && documentIn(record);
      return value && !value.erased ? [{ chat, revision: record.revision, value }] : [];
    });
  };
  const write = async ({ chat, revision, value }: DocumentRecord) => {
    if (!writable()) throw new ChatError("service", "Documents are not offered.");
    return storage.write({ chat, id: value.id, revision: revision + 1, data: encode(value) });
  };
  const deleted = async (chat: string) => {
    const removed = await storage.removed?.();
    if (!removed) return [];
    const current = await storage.records([chat]);
    return removed.messages.flatMap((record): DeletedDocument[] => {
      if (record.chat !== chat) return [];
      const now = current.find(({ id }) => id === record.id);
      if (!now || record.revision + 1 !== now.revision || !documentIn(now)?.erased) return [];
      const value = documentIn(record);
      return value && !value.erased ? [{ chat, shell: now.revision, value }] : [];
    });
  };
  return {
    list, writable, write, deleted, gone: storage.gone,
    // A lost answer can leave even a newly created document under a shell.
    exists: async (chat: string, id: string) => Boolean(await storage.record(chat, id)),
    erase: ({ chat, revision, value: { id } }: DocumentRecord) =>
      storage.write({ chat, id, revision: revision + 1, data: encode({ role: "document", id, erased: true }) }),
    async restore(entry: DeletedDocument) {
      // The list may have stayed open past expiry or eviction.
      const found = (await deleted(entry.chat)).find(({ value, shell }) => value.id === entry.value.id && shell === entry.shell);
      if (!found) throw new ChatError("notFound", "This document can no longer be restored.");
      await write({ chat: found.chat, revision: found.shell, value: { ...found.value, session: crypto.randomUUID() } });
    },
  };
}
