import { type Bytes, fromBase64, toBase64, toHex, utf8 } from "../service/bytes";
import { ChatError, type RemovalWaits } from "./types";

/** What the service takes for one record. */
export const MAX_RECORD = 1024 * 1024;
/** So many chats and projects it keeps for a person. */
export const MAX_CHATS = 20_000;

/** One encrypted entry at the service, and one entry here: a message, or what the list shows of a chat. */
export interface ChatRecord {
  chat: string;
  /** Unique within the chat. The record that describes the chat has the chat's own id. The settings have the account's id as both. */
  id: string;
  /** Counts up from 1 with each write. */
  revision: number;
  data: string;
}

/** The record that describes a chat, and what the service says about the chat. */
export interface ChatHead extends ChatRecord {
  /** The chat is in the bin, and deleted for good at this time. */
  binnedUntil?: number;
  /** The chat is deleted for good at this time, in the bin or not. */
  deleteAt?: number;
  /** Which state of the whole chat this is: it changes with anything in the chat. A deletion names the one that the person saw. */
  state?: number;
  /** Counts up when everything was read anew: the database may have gone back to an older state, and what was known of revisions before says nothing any more. */
  epoch?: number;
  /** It was deleted on this device, and the service has not confirmed it. Nobody is shown it, and what is kept for it here stays. */
  waits?: true;
}

/** A chat, the settings or a project as stored now. Without a head it is gone. */
export interface HeadChange {
  chat: string;
  head?: ChatHead;
  /** It was deleted on this device, and is back: it had changed since the user was asked. */
  back?: true;
  /** Nothing describes it any more. That is no word that it was deleted. */
  lost?: true;
}

export interface DeleteDate {
  chat: string;
  /** `null` for never. */
  deleteAt: number | null;
  /** `ChatHead.state` of the chat that the date was worked out from: one that has another by now keeps its date. */
  state?: number;
}

/** A chat that is to go, as the person saw it. Only one that still is so is deleted: what came since they did not mean. */
export interface Shown {
  chat: string;
  /** `ChatHead.state`. Absent for one that was made here and of which the list did not tell yet: then nobody else may have written in it. */
  state?: number;
  /** Whatever it holds by then: nothing of it was shown. */
  any?: true;
  /** Only what this device alone keeps: throws `RevisionConflict` if its record is another by now, and removes nothing. */
  revision?: number;
  /** With `revision`: what the record says. A writer that begins anew gives other words the same number. */
  data?: string;
}

/** What was deleted, erased or replaced in the last days and can be brought back. */
export interface Removed {
  /** `head`: the record that describes it, empty if that does not open. Without one it never was in a list. */
  chats: readonly { chat: string; at: number; head?: string }[];
  /** Earlier revisions of messages, the last one first. */
  messages: readonly (ChatRecord & { at: number })[];
  /** Some of it had to go early, for want of room. */
  evicted: boolean;
}

/** The list. `partial`: this is not all of it, or nobody knows. */
export interface ReadHeads extends Array<ChatHead> { partial?: true }

/** Records of chats. */
export interface ReadRecords extends Array<ChatRecord> {
  /** Those of the chats of which these are not all. */
  partial?: ReadonlySet<string>;
  /** Why the service could not be asked, if it could not. */
  failure?: unknown;
}

interface Erased {
  /** `ChatHead.state` of the chat as the person saw it. */
  state?: number;
  messages: readonly ChatRecord[];
  images: readonly string[];
  /** Every compaction that covers one of the messages, as it still holds what they said. */
  compactions: readonly string[];
}

/** Someone else wrote the record first: another tab, or another device. */
export class RevisionConflict extends Error {
  readonly current: ChatRecord;

  constructor(current: ChatRecord) {
    super("The record has a newer revision.");
    this.current = current;
  }
}

export interface HeadNews {
  changes: HeadChange[];
  /** With these the list is as the service had it. Otherwise they are only what was done on this device. */
  heard: boolean;
}

/**
 * Where one account's chats and settings are kept between sessions. The data is
 * what the user wrote, so an implementation that keeps it anywhere but in
 * memory must encrypt it on this device, bound to its chat, id and revision.
 */
export interface ChatStorage {
  /** On a device shared by tabs. */
  alone?: SharedValues["alone"];
  holder?: SharedValues["holder"];
  /** Waits alongside other tabs for a window to close, then recovers its records one tab at a time. */
  recover?: SharedValues["alone"];
  /** The record that describes each chat, and the settings. `here`: as this device knows them, without asking anybody. */
  heads(here?: boolean): Promise<ReadHeads>;
  /**
   * Waits for a change of any head, whoever made it, and tells how each is now.
   * Returns none when nothing changed for a while, and the first time as soon as
   * the service was heard. Storage that only this app writes does not have it.
   */
  changes?(): Promise<HeadNews>;
  /** Brings the list here to what the service has, or one chat with its messages, or `all` of them. Rejects when that cannot be asked, where `heads` and `records` would do with what is here. */
  sync?(chat?: string): Promise<void>;
  /** Sends what was deleted or restored without a connection. `changes` does too, but one that waits already would do it late. */
  deliver?(): Promise<void>;
  /** The same, and waits for it. Rejects unless the service has answered all of it. Tells which chats were not deleted, as they had changed since the user was asked. */
  delivered?(): Promise<ReadonlySet<string>>;
  /** Which of these chats are gone for good. Rejects when that cannot be asked: one that this device does not find may still be there. */
  gone?(chats: readonly string[]): Promise<readonly string[]>;
  /** Every record of these chats, and which of them are not whole. Those with no newer revision than the known one may be left out. `here`: as with `heads`. One that does not open has no data. */
  records(chats: readonly string[], known?: (id: string) => number, here?: boolean): Promise<ReadRecords>;
  /**
   * How far this device has read the changes of a chat, by the service's count.
   * Asked before `records`, it says that whatever was deleted up to there is not among them.
   */
  readTo(chat: string): Promise<number>;
  /** One record as it is now. */
  record(chat: string, id: string): Promise<ChatRecord | undefined>;
  /** Account-scoped name for the sealed import secret. */
  idFor(name: string): Promise<string>;
  /** Also includes chats with no summary, for the service limit and interrupted projects. */
  slots?(): Promise<string[]>;
  reserve?(chat: string): Promise<void>;
  /** Space available before import, including the service slots still reserved for deletions. */
  capacity?(): Promise<{ bytes: number; deleted: number }>;
  /** The records of a chat as the service has them, whatever this device keeps. */
  stored?(chat: string): Promise<ChatRecord[]>;
  /** The same for an image. */
  storedBlob?(chat: string, id: string): Promise<string | undefined>;
  /**
   * Writes the next revision. Throws `RevisionConflict` when the stored one is not
   * the one before it, and `ChatError` with `busy` for a reply the service still writes.
   * `follows`, only for what this device alone keeps: throws `notFound` when none is stored any more, or if false `RevisionConflict` when there is one.
   */
  write(record: ChatRecord & { follows?: boolean }): Promise<void>;
  /**
   * Notes on this device what is to change in the record that describes a chat, so that `noted` still
   * has it if the app ends before `write` is done. `join` makes the note from the one there, which may
   * be another tab's, and may be called again. Tells whether it stays when the app ends. Storage that
   * only this app writes does not have it.
   */
  note?(chat: string, join: (noted: string | undefined) => string | undefined): Promise<boolean>;
  /** What is noted, by chat: of all, or of this one. */
  noted?(chat?: string): Promise<ReadonlyMap<string, string>>;
  /** How many notes do not open. They are kept. Those that open by now are among the others again. */
  asideNotes?(): Promise<number>;
  /** An image or the text of a project's file, kept apart from what names it and never replaced. */
  readBlob(chat: string, id: string): Promise<string | undefined>;
  writeBlob(chat: string, id: string, data: string): Promise<void>;
  removeBlob(chat: string, id: string): Promise<void>;
  /** The same for a file as it is, for the user's computer or from it. This device keeps no copy. A storage for drafts does not have it. */
  readFile?(chat: string, id: string): Promise<Bytes | undefined>;
  writeFile?(chat: string, id: string, data: Bytes): Promise<void>;
  /** Sends a file for the computer with this place to the run with this id, which has not started. The service removes it with the run, or after an hour. */
  sendRunFile?(run: string, computer: string, file: { id: string; data: Bytes }, signal: AbortSignal): Promise<void>;
  /**
   * Deletes messages, all in one step: writes these shells over them, and
   * removes the images and the summaries named. Throws `RevisionConflict`, or
   * `ChatError` with `conflict`, when the chat is no more in the state that was shown.
   */
  erase(chat: string, erased: Erased): Promise<void>;
  /**
   * Puts a chat into the bin, and tells when it is deleted for good. Nothing of it
   * is lost until then, but it takes nothing new: `ChatError` with `binned`.
   * Doing it again changes nothing. A chat that is gone is `notFound`.
   * Storage that others write too may note it here and do it once it can, as with
   * `restore` and `remove`: of a chat's notes the last one counts, whatever other
   * devices did since. `after`: what is being written to the chat, which goes first.
   */
  bin(chat: string, after?: Promise<unknown>): Promise<number>;
  /** Takes a chat out of the bin. One that is gone is `notFound`. */
  restore(chat: string): Promise<void>;
  /**
   * Sets when chats are deleted for good by themselves, for any number of them, and
   * returns the dates that hold now: one less than a day ahead is moved to that. A
   * chat that is gone is missing, and so is one that changed meanwhile.
   */
  setDeleteDates(dates: readonly DeleteDate[]): Promise<readonly DeleteDate[]>;
  /**
   * Deletes a chat with all its records and images, if it is still as it was shown. Otherwise it is back:
   * `HeadChange.back`.
   */
  remove(shown: Shown, after?: Promise<unknown>, kind?: string): Promise<void>;
  /** What can be brought back. Rejects when the service cannot be asked. */
  removed?(): Promise<Removed>;
  /** Brings back a deleted chat, or these images of one that is there. */
  bringBack?(chat: string, images?: readonly string[]): Promise<void>;
  /** How something of this `kind` waits that was removed here and that the service has not confirmed. `tried`: once it was asked. Storage that does it at once does not have it. */
  removing?(kind: string, tried?: boolean): Promise<RemovalWaits | undefined>;
}

/** The part of NSH's `Storage` used here. */
export interface KeyValues {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

/** Values of which many are read or written at once: one by one, each costs a way to the disk and back. */
export interface ManyValues extends KeyValues {
  getItems(keys: readonly string[]): Promise<(string | null)[]>;
  /** The keys that begin with one of the prefixes. */
  keysOf(...prefixes: string[]): Promise<string[]>;
  /** The same with their values. */
  entriesOf(...prefixes: string[]): Promise<[key: string, value: string][]>;
  /** Writes in this order. `null` removes. */
  write(changes: readonly (readonly [key: string, value: string | null])[]): Promise<void>;
}

/** Values that several tabs may read and write. */
export interface SharedValues extends ManyValues {
  /**
   * Does `work` as one step: no other tab changes anything meanwhile, and all it wrote
   * is kept, or nothing if it fails. It may wait for nothing but these values.
   */
  together<T>(work: (values: ManyValues) => Promise<T>): Promise<T>;
  /** Does `work`, which may take long, while no other tab does the like with the same chat. `ifFree`: and does not do it at all when one does. */
  alone(chat: string, work: () => Promise<void>, ifFree?: true): Promise<void>;
  /** Which page does `alone` work with it now. */
  holder?(chat: string): Promise<string | undefined>;
  /** Whether what was written there is lost when the page closes, for want of room. */
  unkept?(key: string): boolean;
}

/** What was changed, each key where it was changed last. `null` removed it. */
type Changed = Map<string, string | null>;

/** Does `work` on values that are at hand once they were read, with what was `changed` over them. What it changes is only added there. */
async function layered<T>(values: ManyValues, changed: Changed, work: (values: ManyValues) => Promise<T>): Promise<T> {
  const known = new Map(changed);
  const change = (key: string, value: string | null) => {
    known.set(key, value);
    changed.delete(key);
    changed.set(key, value);
  };
  const getItems = async (keys: readonly string[]) => {
    const missing = [...new Set(keys)].filter((key) => !known.has(key));
    if (missing.length) (await values.getItems(missing)).forEach((value, at) => { known.set(missing[at]!, value); });
    return keys.map((key) => known.get(key)!);
  };
  const begins = (key: string, prefixes: readonly string[]) => prefixes.some((prefix) => key.startsWith(prefix));
  const keysOf = async (...prefixes: string[]) => {
    const keys = new Set(await values.keysOf(...prefixes));
    for (const [key, value] of changed) if (value === null) keys.delete(key); else if (begins(key, prefixes)) keys.add(key);
    return [...keys];
  };
  return work({
    getItem: async (key) => (await getItems([key]))[0]!,
    setItem: async (key, value) => change(key, value),
    removeItem: async (key) => change(key, null),
    keys: () => keysOf(""),
    getItems, keysOf,
    async entriesOf(...prefixes) {
      const entries = new Map(await values.entriesOf(...prefixes));
      for (const [key, value] of changed) {
        if (value === null) entries.delete(key);
        else if (begins(key, prefixes)) entries.set(key, value);
      }
      return [...entries];
    },
    write: async (changes) => { for (const [key, value] of changes) change(key, value); },
  });
}

/** The same, and writes at its end all that `work` changed, at once. Nothing is written when it fails. */
export async function staged<T>(values: ManyValues, work: (values: ManyValues) => Promise<T>): Promise<T> {
  const changed: Changed = new Map();
  const result = await layered(values, changed, work);
  if (changed.size) await values.write([...changed]);
  return result;
}

/**
 * Values that are only a copy, on a device that may run out of room. From the first write that finds
 * none, whatever changes is kept in memory. What is on the device stays as it was, and so still fits
 * together: the next start goes on from there. `onFull` is called then. The values that begin with
 * `held` are kept in memory from that moment on too: they say how far the others go, and another tab
 * that finds room may move them. `work` may be called twice.
 */
export function roomy(values: SharedValues, onFull: () => void, held?: string): SharedValues {
  let rest: Changed | undefined;
  const inMemory = <T>(work: (values: ManyValues) => Promise<T>): Promise<T> => values.together(async (now) => {
    const changed: Changed = new Map(rest ?? (held === undefined ? [] : await now.entriesOf(held)));
    const result = await layered(now, changed, work);
    if (!rest) onFull();
    rest = changed;
    return result;
  });
  // One after another in this tab: `values` may call `work` before it is its turn, and each builds on what the one before left in memory.
  let last: Promise<unknown> = Promise.resolve();
  const together = <T>(work: (values: ManyValues) => Promise<T>): Promise<T> => {
    const done = last.then(() => rest ? inMemory(work) : values.together((now) => staged(now, work)).catch((error) => {
      if (error?.name !== "QuotaExceededError") throw error;
      return inMemory(work);
    }));
    last = done.catch(() => {});
    return done;
  };
  const read = <T>(work: (values: ManyValues) => Promise<T>) => rest ? layered(values, new Map(rest), work) : work(values);
  return {
    together, alone: values.alone, unkept: (key) => Boolean(rest?.has(key)),
    getItem: (key) => read((now) => now.getItem(key)),
    getItems: (keys) => read((now) => now.getItems(keys)),
    keys: () => read((now) => now.keys()),
    keysOf: (...prefixes) => read((now) => now.keysOf(...prefixes)),
    entriesOf: (...prefixes) => read((now) => now.entriesOf(...prefixes)),
    setItem: (key, value) => together((now) => now.setItem(key, value)),
    removeItem: (key) => together((now) => now.removeItem(key)),
    write: (changes) => together((now) => now.write(changes)),
  };
}

/** The device could not store something without which the user cannot go on. */
export class NotKept extends Error {
  constructor(cause: unknown) {
    super("This device could not store it.", { cause });
  }
}

/** `SharedValues.alone` within one window. */
export function inTurns(): SharedValues["alone"] {
  const last = new Map<string, Promise<void>>();
  return (name, work, ifFree) => {
    const before = last.get(name);
    if (before && ifFree) return Promise.resolve();
    const done = before ? before.then(work) : work();
    const over = done.catch(() => {}).then(() => { if (last.get(name) === over) last.delete(name); });
    last.set(name, over);
    return done;
  };
}

/** Of an app, whose windows are one program: nobody else writes, but its own steps still take turns, as in a browser. */
export function unshared(values: ManyValues): SharedValues {
  let last: Promise<unknown> = Promise.resolve();
  return {
    ...values,
    together(work) {
      const done = last.then(() => work(values));
      last = done.catch(() => {});
      return done;
    },
    alone: (_chat, work) => work(),
  };
}

/** How long the bin keeps a chat. The service decides it. */
export const BIN = 30 * 24 * 60 * 60 * 1000;

/** The least time before a chat is deleted by itself. The service decides it. */
const LEAST = 24 * 60 * 60 * 1000;

/** Keeps the data as it is given: for memory, tests and sample chats only. */
export function plainStorage(values: KeyValues & Partial<Pick<SharedValues, "together">>, prefix = "", now = Date.now): ChatStorage {
  const place = (chat: string, id: string) => `${prefix}${chat}/${id}`;
  const image = (chat: string, id: string) => place(chat, `image/${id}`);
  const bin = (chat: string) => place(chat, "bin/until");
  const deletion = (chat: string) => place(chat, "delete/at");
  const timeAt = async (key: string, from: KeyValues = values) => Number(await from.getItem(key)) || undefined;
  const binnedUntil = (chat: string, from?: KeyValues) => timeAt(bin(chat), from);
  /** One step, also for other tabs where they share the values. */
  const together = <T>(work: (values: KeyValues) => Promise<T>) => values.together ? values.together(work) : work(values);
  const existing = async (chat: string) => {
    if (await values.getItem(place(chat, chat)) === null) throw new ChatError("notFound", "The chat was deleted.");
  };
  /** A reply that was under way when its chat went into the bin is still saved. */
  const takesNew = async (chat: string, from?: KeyValues) => {
    if (await binnedUntil(chat, from)) throw new ChatError("binned", "The chat is in the bin.");
  };
  const remove = async (chat: string, from: KeyValues = values) => {
    // First what makes it a chat: if the app closes now, the rest is nothing.
    await from.removeItem(place(chat, chat));
    for (const key of await from.keys()) if (key.startsWith(place(chat, ""))) await from.removeItem(key);
  };
  const read = async (chat: string, id: string, from: KeyValues = values): Promise<ChatRecord | undefined> => {
    const value = await from.getItem(place(chat, id));
    if (value === null) return undefined;
    const space = value.indexOf(" ");
    return { chat, id, revision: Number(value.slice(0, space)), data: value.slice(space + 1) };
  };
  /** Chat and record id of every record. */
  const list = async () => (await values.keys())
    .filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length).split("/"))
    .filter((names): names is [string, string] => names.length === 2);
  const readAll = async (names: [string, string][]) =>
    (await Promise.all(names.map(([chat, id]) => read(chat, id)))).filter((record) => record !== undefined);
  /** The check and the write are one step, so writes take turns. */
  let last = Promise.resolve();
  return {
    async heads() {
      const heads = await Promise.all((await readAll((await list()).filter(([chat, id]) => chat === id)))
        .map(async (head) => ({ ...head, binnedUntil: await binnedUntil(head.chat), deleteAt: await timeAt(deletion(head.chat)) })));
      const over = heads.filter((head) => Math.min(head.binnedUntil ?? Infinity, head.deleteAt ?? Infinity) <= now());
      for (const { chat } of over) await remove(chat);
      return heads.filter((head) => !over.includes(head));
    },
    records: async (chats) => readAll((await list()).filter(([owner]) => chats.includes(owner))),
    // Here nothing is ever behind.
    readTo: async () => 0,
    record: (chat, id) => read(chat, id),
    slots: async () => [...new Set((await values.keys()).filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length).split("/", 1)[0] ?? ""))],
    reserve: (chat) => values.setItem(place(chat, "key/slot"), "1"),
    async idFor(name) {
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(name)));
      return toHex(hash).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, "$1-$2-$3-$4-$5");
    },
    write({ chat, id, revision, data, follows }) {
      const written = last.then(() => together(async (from) => {
        const current = await read(chat, id, from);
        if (current && (follows === false || current.revision !== revision - 1)) throw new RevisionConflict(current);
        if (!current && follows) throw new ChatError("notFound", "The record was removed.");
        if (!current) await takesNew(chat, from);
        if (utf8(data).length > MAX_RECORD) throw new ChatError("tooLarge", "The record is too large.");
        await from.setItem(place(chat, id), `${revision} ${data}`);
      }));
      last = written.catch(() => {});
      return written;
    },
    gone: async (chats) => (await Promise.all(chats.map(async (chat) => await values.getItem(place(chat, chat)) === null ? chat : []))).flat(),
    readBlob: async (chat, id) => await values.getItem(image(chat, id)) ?? undefined,
    async writeBlob(chat, id, data) {
      await takesNew(chat);
      await values.setItem(image(chat, id), data);
    },
    removeBlob: (chat, id) => values.removeItem(image(chat, id)),
    async readFile(chat, id) {
      const data = await values.getItem(image(chat, id));
      return data === null ? undefined : fromBase64(data);
    },
    async writeFile(chat, id, data) {
      await takesNew(chat);
      await values.setItem(image(chat, id), toBase64(data));
    },
    erase(chat, { messages, images, compactions }) {
      const written = last.then(async () => {
        await takesNew(chat);
        for (const { id, revision } of messages) {
          const current = await read(chat, id);
          if (current?.revision !== revision - 1) throw current ? new RevisionConflict(current) : new ChatError("conflict", "The message is gone.");
        }
        for (const { id, revision, data } of messages) await values.setItem(place(chat, id), `${revision} ${data}`);
        for (const id of images) await values.removeItem(image(chat, id));
        for (const id of compactions) await values.removeItem(place(chat, id));
      });
      last = written.catch(() => {});
      return written;
    },
    async bin(chat, after) {
      await after;
      await existing(chat);
      const until = await binnedUntil(chat) ?? now() + BIN;
      await values.setItem(bin(chat), String(until));
      return until;
    },
    async restore(chat) {
      await existing(chat);
      await values.removeItem(bin(chat));
    },
    async setDeleteDates(dates) {
      const set: DeleteDate[] = [];
      for (const { chat, deleteAt } of dates) {
        if (!await read(chat, chat)) continue;
        const at = deleteAt && Math.max(deleteAt, now() + LEAST);
        await (at ? values.setItem(deletion(chat), String(at)) : values.removeItem(deletion(chat)));
        set.push({ chat, deleteAt: at });
      }
      return set;
    },
    async remove({ chat, revision, data }, after) {
      await after;
      if (revision === undefined) return remove(chat);
      await together(async (from) => {
        const current = await read(chat, chat, from);
        if (current && (current.revision !== revision || (data !== undefined && current.data !== data))) throw new RevisionConflict(current);
        if (current) await remove(chat, from);
      });
    },
  };
}

export function memoryValues(): SharedValues {
  const values = new Map<string, string>();
  const entriesOf = async (...prefixes: string[]) => [...values].filter(([key]) => prefixes.some((prefix) => key.startsWith(prefix)));
  return unshared({
    getItem: async (key) => values.get(key) ?? null,
    setItem: async (key, value) => void values.set(key, value),
    removeItem: async (key) => void values.delete(key),
    keys: async () => [...values.keys()],
    getItems: async (keys) => keys.map((key) => values.get(key) ?? null),
    keysOf: async (...prefixes) => (await entriesOf(...prefixes)).map(([key]) => key),
    entriesOf,
    write: async (changes) => { for (const [key, value] of changes) if (value === null) values.delete(key); else values.set(key, value); },
  });
}

/** Forgets everything when the app closes. */
export const memoryStorage = () => plainStorage(memoryValues());
