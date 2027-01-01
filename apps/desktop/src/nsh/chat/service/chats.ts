// The chats of one vault. The service holds them, and this device keeps a copy
// of the same ciphertext to read without a connection.
import { rememberRemoval } from "../engine/move";
import { decode, type Head, isChat } from "../engine/stored";
import { offered } from "../engine/trial";
import { BIN, type ChatHead, type ChatRecord, type ChatStorage, type DeleteDate, type KeyValues, type HeadChange, type ManyValues, type ReadHeads, type ReadRecords, type Removed, RevisionConflict, type SharedValues, staged } from "../engine/storage";
import { encodeMessage } from "../engine/stored";
import { ChatError, type TurnStore } from "../engine/types";
import { type Bytes, fromBase64, fromUtf8, readAll, randomBytes, toBase64, utf8 } from "./bytes";
import { type RecordCipher, Unanswered } from "./channel";
import { type AccountKey, idFrom, unwrapChatKey, wrapChatKey } from "./keys";
import { refusedWith, shutOut, type VaultService } from "./service";
import { sumOf } from "./sum";

interface WrappedKey {
  wrapped_key: string;
  key_version: number;
}

interface WireChat extends Partial<WrappedKey> {
  id: string;
  /** Which change of the vault made it so. */
  seq?: number;
  deleted: boolean;
  binned_until?: string;
  delete_at?: string | null;
}

/** How many seconds a request waits for a change, at most. */
const WAIT = 50;

/**
 * What the user last did to a chat and the service has not confirmed. It waits in the copy,
 * so that it holds after a restart, for every tab, and without a connection. A chat goes
 * into the bin and out of it whatever other devices did since. It is deleted only if it is still
 * what the person was shown, and until the service has done it, this device has it too.
 */
interface Waiting {
  to: "remove" | "bin" | "restore";
  at: number;
  /** What was deleted, if it is no chat. */
  kind?: string;
  /** Which state of the chat is to be deleted: `seq` as the person saw it, and never a later one but for what this device wrote itself. */
  state?: number;
  any?: true;
  /** The service has done it, and has not told of it with its changes yet. */
  done?: true;
}

const WAITING = "waiting/";
const waitingOf = async (values: KeyValues, chat: string): Promise<Waiting | undefined> => {
  const kept = await values.getItem(WAITING + chat);
  return kept === null ? undefined : JSON.parse(kept);
};
const allWaiting = async (values: ManyValues) => (await values.entriesOf(WAITING)).map(([key, kept]): Waiting & { chat: string } => ({ chat: key.slice(WAITING.length), ...JSON.parse(kept) })).filter(({ done }) => !done);
/** How many chats were deleted here, or put into the bin, and the service does not know it. */
export const deletionsWaiting = async (copy: ManyValues): Promise<number> => (await allWaiting(copy)).filter(({ to }) => to !== "restore").length;

/** What the user changed of a chat in the list and the service may not have, sealed with the chat's key. */
const NOTED = "noted/";

/** In place of a chat's id, all chats with all their records. */
const ALL = "all";
// Its keys have letters, digits, `-` and `/` alone: apps keep it as files.
const cursorAt = (chat = "") => `cursor/${chat}`;
const isCursor = (cursor: string | null) => cursor !== null && /^\d{1,16}$/.test(cursor);
/**
 * What the service said last of a chat: its `sum`; and the sum of the list. Whether the copy
 * is whole is worked out from what is really in it, each time, and compared with that: a file that was lost,
 * or an app that ended in the middle, shows by itself.
 */
const sumAt = (chat = "") => `sum/${chat}`;
/** In place of the sum of the list: this device changed it since. The next look for changes brings the new one. */
const CHANGED = "changed";
/** Whether the list was read into this copy before, so that it can be shown from there. */
export const hasList = async (copy: ManyValues): Promise<boolean> => (await copy.getItems([cursorAt(), cursorAt(ALL)])).some(isCursor);
/** A note that did not open. Another one took its place, and this one is tried again at each start. */
const ASIDE = "aside/";
/** How many wraps a note keeps: the account key may change again before it is stored. */
const WRAPS = 4;
/** A note, with the wraps of a key of its own before it if it has one. */
const inNote = (noted: string) => {
  const parts = noted.split(" ");
  return { wraps: parts.slice(0, -1), ciphertext: parts.at(-1)! };
};
/** The first that the account key opens, whatever the others are. */
const ownKey = (key: AccountKey, chat: string, wraps: readonly string[]) => Promise.any(wraps.map(async (wrapped) => unwrapChatKey(key, chat, wrapped)));
const workingWrap = async (key: AccountKey, chat: string, wraps: readonly string[]): Promise<string | undefined> => {
  for (const wrapped of wraps) if (await unwrapChatKey(key, chat, wrapped).then(() => true, () => false)) return wrapped;
  return undefined;
};
/**
 * The settings that wait on this device before any are stored have a key of their own, wrapped with the account
 * key. Before another account key takes its place here, it is wrapped with that one too: the old wraps stay, for
 * an app that ends in between. One that the key before does not open stays as it is, and is no reason to fail.
 */
export async function carryNote(copy: SharedValues, from: AccountKey, to: AccountKey): Promise<void> {
  for (const at of [NOTED + from.vault, ASIDE + from.vault]) {
    for (;;) {
      const noted = await copy.getItem(at);
      if (!noted) break;
      const { wraps, ciphertext } = inNote(noted);
      if (!wraps.length || await ownKey(to, from.vault, wraps).catch(() => undefined)) break;
      // The one that works now stays whatever comes: the next key may never take its place.
      const works = await workingWrap(from, from.vault, wraps);
      if (!works) break;
      const wrapped = await wrapChatKey(to, from.vault, await unwrapChatKey(from, from.vault, works));
      const next = [wrapped, works, ...wraps.filter((one) => one !== works).slice(0, WRAPS - 2), ciphertext].join(" ");
      // Another tab may have noted something meanwhile.
      if (await copy.together(async (now) => await now.getItem(at) === noted && (await now.setItem(at, next), true))) break;
    }
  }
}

/** How many deletions are sent at the same time. */
const DELIVERIES = 4;
/** How many chats of the list are read again when they do not open. With more of them the copy is not what is wrong. */
const MENDS = 20;
/** How many dates the service takes at once. */
const DATES = 1000;

const timeOf = (date?: string | null) => date ? Date.parse(date) : undefined;
const dateOf = (time: number | null) => time === null ? null : new Date(time).toISOString();

interface WireRecord {
  id: string;
  chat_id: string;
  revision?: number;
  ciphertext?: string;
  deleted?: true;
}

interface Sealed {
  id: string;
  revision: number;
  ciphertext: string;
}

interface Changes {
  cursor: number;
  more: boolean;
  chats: WireChat[];
  records: WireRecord[];
  /** At the end of a read of one chat. */
  inventory?: Inventory;
  /** At the end of a read of the list. */
  sum?: string;
}

/** What there is of a chat at the service. */
interface Inventory {
  id: string;
  state: number;
  sum: string;
  binned_until?: string;
}

/** A page of what was deleted, erased or replaced. */
interface WireRemoved {
  chats: { id: string; removed_at: string; wrapped_key: string; revision?: number; ciphertext?: string }[];
  records: { n: number; chat_id: string; id: string; revision: number; ciphertext: string; removed_at: string }[];
  more: boolean;
  evicted: boolean;
}

/** What `RunStart.store` holds of a turn. */
interface SealedTurn {
  chat_id: string;
  chat_key: string;
  new_chat?: WrappedKey;
  read_to?: number;
  reply: { record_id: string; parent_id: string; created_at: number; base_revision: number; append: boolean };
  records: { id: string; revision: number; ciphertext: string }[];
  delete_at?: string | null;
}

export interface VaultChats extends ChatStorage {
  /** What the service needs to store a turn's reply and records with its start. */
  sealTurn(store: TurnStore, append: boolean): Promise<SealedTurn>;
  /** The service stored them. */
  keepTurn(turn: SealedTurn, run?: { id: string; model: string; at: number }): Promise<void>;
  /** Nothing for a chat this device does not know. */
  keyOf(chat: string): Promise<Bytes | undefined>;
  /** The key of every chat, wrapped with the vault's next account key. */
  wrapFor(next: AccountKey): Promise<Record<string, string>>;
}

export function vaultChats({ service, key: account, cipher, copy }: {
  service: VaultService;
  key: AccountKey;
  cipher: RecordCipher;
  /** Empty for a vault this device has not used before. It needs no encryption of its own. */
  copy: SharedValues;
}): VaultChats {
  const { vault } = account;
  const { send, ask } = service;

  // --- The copy ---
  const chatAt = (chat: string) => `chat/${chat}`;
  const recordAt = (chat: string, id = "") => `record/${chat}/${id}`;
  const blobAt = (chat: string, id = "") => `blob/${chat}/${id}`;
  /** Does it in one transaction, with one way there for all that it writes. */
  const step = async <T>(work: (now: ManyValues) => Promise<T>): Promise<T> => {
    const once = () => copy.together((now) => staged(now, work));
    try {
      return await once();
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      // Something in the copy is damaged. The service has all of it, and is asked again.
      keys.clear();
      await copy.together((now) => staged(now, (all) => empty(undefined, all)));
      return once();
    }
  };
  /** The chats that this tab changed in the copy since it last told of changes. */
  let touched = new Set<string>();
  /** How far the list was read when this tab told of all of it, or read on itself. Nothing if another tab did meanwhile. */
  let covered: number | undefined;
  /** How often all was read anew, maybe from an older state of the database. */
  let epoch = 0;
  /** Takes a chat out of the copy. What the user changed in it here goes too only when it `isDeleted`: this device may just have lost a file. */
  const forget = async (chat: string, from: ManyValues, isDeleted = false) => {
    touched.add(chat);
    keys.delete(chat);
    await changedList(from);
    for (const key of [sumAt(chat), cursorAt(chat), chatAt(chat), ...isDeleted ? [NOTED + chat, ASIDE + chat] : [], ...await from.keysOf(recordAt(chat), blobAt(chat))]) await from.removeItem(key);
  };
  const changedList = async (now: KeyValues) => { if (await now.getItem(sumAt()) !== null) await now.setItem(sumAt(), CHANGED); };
  const keptChat = async (chat: string, from: KeyValues = copy): Promise<Omit<WireChat, "id" | "deleted"> | undefined> => {
    const kept = await from.getItem(chatAt(chat));
    return kept === null ? undefined : JSON.parse(kept);
  };
  /**
   * Keeps what the service said of a chat, unless what is here is newer. A chat that is
   * not here although the list was read past this change was deleted since, and stays so.
   * Tells whether the chat is here. `isRead`: the service was asked for all of it just now.
   */
  const keepChat = async ({ id, seq = 0, wrapped_key, key_version, binned_until, delete_at }: Omit<WireChat, "deleted">, to: KeyValues, isRead = false): Promise<boolean> => {
    const here = await keptChat(id, to);
    if (here ? seq < (here.seq ?? 0) : !isRead && seq > 0 && seq <= await readTo(undefined, to)) return Boolean(here);
    const waiting = await waitingOf(to, id);
    if (waiting?.done) {
      // The answer may be from before the deletion. What is newer was brought back since.
      if (seq <= (waiting.state ?? Infinity)) return false;
      await to.removeItem(WAITING + id);
    }
    touched.add(id);
    if (seq !== here?.seq) await changedList(to);
    await to.setItem(chatAt(id), JSON.stringify({ seq, wrapped_key, key_version, binned_until, delete_at }));
    return true;
  };
  const chatsIn = async (values: ManyValues) => (await values.keysOf(chatAt(""))).map((key) => key.slice(chatAt("").length));
  /** One whose revision is damaged has the revision 0 and opens nowhere: it is read from the service again, and whatever comes from there takes its place. */
  const recordIn = (value: string | null | undefined) => {
    if (value == null) return undefined;
    // A local reply before the first service revision. Any real revision supersedes it.
    if (value.startsWith("pending ")) return { revision: 0, ciphertext: value.slice(8) };
    const space = value.indexOf(" ");
    const revision = Number(value.slice(0, space));
    return space > 0 && Number.isSafeInteger(revision) && revision > 0 ? { revision, ciphertext: value.slice(space + 1) } : { revision: 0, ciphertext: "" };
  };
  const kept = async (chat: string, id: string, from: KeyValues = copy) => recordIn(await from.getItem(recordAt(chat, id)));
  /** A page of changes may be older than what this device wrote meanwhile. */
  const keep = async (chat: string, { id, revision, ciphertext }: Sealed, to: KeyValues) => {
    if (((await kept(chat, id, to))?.revision ?? 0) >= revision) return;
    if (id === chat) {
      touched.add(chat);
      await changedList(to);
    }
    await to.setItem(recordAt(chat, id), `${revision} ${ciphertext}`);
  };
  /** What the copy really has of a chat. */
  const contentOf = async (chat: string, now: ManyValues) =>
    sumOf((await now.entriesOf(recordAt(chat))).map(([key, value]) => [key.slice(recordAt(chat).length), recordIn(value)!.revision]));
  /** Whether that is all the service had of it when it last said so. */
  const isWhole = async (chat: string, now: ManyValues) => await now.getItem(sumAt(chat)) === await contentOf(chat, now);
  const noteSum = ({ id, sum }: Inventory, now: KeyValues) => now.setItem(sumAt(id), sum);
  /** Does to the content of a chat what the service has just done. What was whole before is so afterwards. */
  const along = async (chat: string, now: ManyValues, change: () => Promise<unknown>) => {
    const before = await isWhole(chat, now);
    await change();
    if (before) await now.setItem(sumAt(chat), await contentOf(chat, now));
  };
  /** Keeps what this device wrote, or was told in place of it, while the chat is here. */
  const keepAll = async (chat: string, records: readonly Sealed[], to: ManyValues) => {
    if (await keptChat(chat, to)) await along(chat, to, async () => { for (const record of records) await keep(chat, record, to); });
  };
  /** What this device wrote brought a chat from one state to the next, and nobody else was in between. Whoever saw the one knows the other. */
  const steps = new Map<string, number>();
  const stepOf = (chat: string, state: number) => `${chat} ${state}`;
  const nowAfter = (chat: string, state: number): number => { const next = steps.get(stepOf(chat, state)); return next === undefined ? state : nowAfter(chat, next); };
  const noteStep = async (chat: string, { before, state }: { before: number; state: number }, now: KeyValues) => {
    // Nothing changed, as when it was done before.
    if (before === state) return;
    steps.set(stepOf(chat, before), state);
    const waiting = await waitingOf(now, chat);
    if (waiting && !waiting.done && waiting.state === before) await now.setItem(WAITING + chat, JSON.stringify({ ...waiting, state }));
    const here = await keptChat(chat, now);
    if (here?.seq !== before) return;
    touched.add(chat);
    await changedList(now);
    await now.setItem(chatAt(chat), JSON.stringify({ ...here, seq: state }));
  };

  /** How far the copy has the changes of a chat: read for it alone, or with those of all. */
  const cursors = async (chat?: string, from: KeyValues = copy) =>
    (await Promise.all([cursorAt(chat), cursorAt(ALL)].map((key) => from.getItem(key)))).filter(isCursor).map(Number);
  const readTo = async (chat?: string, from?: KeyValues) => Math.max(0, ...await cursors(chat, from));

  const changesAfter = (cursor: number, chat?: string) => `/v1/changes?after=${cursor}&${chat === ALL ? "" : chat ? `chat=${chat}` : "summaries=true"}`;

  const take = async (page: Changes, to: ManyValues, isRead = false) => {
    // At once what the following asks for one by one.
    const chats = new Set([...page.chats.map(({ id }) => id), ...page.records.map((record) => record.chat_id)]);
    for (const chat of chats) touched.add(chat);
    await to.getItems([sumAt(), ...[...chats].flatMap((chat) => [chatAt(chat), WAITING + chat]), ...page.records.map((record) => recordAt(record.chat_id, record.id))]);
    const gone = new Set<string>();
    for (const changed of page.chats) {
      if (changed.deleted) await to.removeItem(WAITING + changed.id);
      if (changed.deleted) await forget(changed.id, to, true);
      else if (!await keepChat(changed, to, isRead)) gone.add(changed.id);
    }
    for (const { id, chat_id, revision, ciphertext, deleted } of page.records) {
      if (gone.has(chat_id) || (await waitingOf(to, chat_id))?.done) continue;
      if (deleted) await to.removeItem(recordAt(chat_id, id));
      else await keep(chat_id, { id, revision: revision!, ciphertext: ciphertext! }, to);
    }
  };
  /**
   * At the end of a read of `chat` or `ALL` the copy has every chat of it: records of one that it does
   * not have were deleted with it. One with a cursor of its own may still be read by another tab.
   */
  const tidy = async (chat: string, to: ManyValues) => {
    // The settings are there once somebody changed them. Until then only a note may be here.
    if (chat !== ALL) return chat === vault || await keptChat(chat, to) ? undefined : forget(chat, to);
    const here = new Set(await chatsIn(to));
    const gone = new Set((await to.keysOf("record/", "blob/")).map((key) => key.split("/")[1]!).filter((id) => !here.has(id)));
    for (const id of gone) if (await to.getItem(cursorAt(id)) === null) await forget(id, to);
  };
  /**
   * Empties the copy, which but for what waits holds nothing that the service does not have. The cursors of
   * `chat` go last: where an app that ends meanwhile keeps the half of it, they are still
   * too old, and all is read again.
   */
  const empty = async (chat: string | undefined, from: ManyValues) => {
    const own = [cursorAt(chat), cursorAt(ALL)];
    const turn = (key: string) => own.includes(key) ? 2 : key.startsWith(cursorAt()) || key.startsWith(sumAt()) ? 0 : 1;
    for (const key of (await from.keys()).sort((one, other) => turn(one) - turn(other))) {
      // Nobody will tell of what was deleted before.
      const waits = key.startsWith(NOTED) || key.startsWith(ASIDE) || key.startsWith(WAITING) && await waitingOf(from, key.slice(WAITING.length)).then((note) => note && !note.done, () => false);
      if (!waits) await from.removeItem(key);
    }
  };

  /** Brings the copy up to date: one chat, `ALL` of them, or what the list shows of them. A chat that is not whole then is read again from the start. */
  const pull = async (chat?: string): Promise<void> => {
    /** How far the copy was when this read, or its last page, began. */
    let from = await readTo(chat);
    // Only a nonzero cursor tells us the database was restored. Check the list before the first full read advances its cursor too.
    if (chat === ALL && !from && await copy.getItem(cursorAt()) !== null) await pull();
    /** Where it was damaged, all is read again. */
    const isLost = (await copy.getItems([cursorAt(chat), cursorAt(ALL)])).some((cursor) => cursor !== null && !isCursor(cursor));
    let after = isLost ? 0 : from;
    /**
     * This read began at 0, so what was deleted before does not matter to it. Only while
     * its pages follow each other: after a lost answer the database may be another state
     * of itself, and the next read starts from the kept cursor without this.
     */
    let whole = !after;
    /** All pages of a read that takes the place of a copy that is too old. */
    let instead: Changes[] | undefined = isLost ? [] : undefined;
    for (;;) {
      let page: Changes;
      try {
        page = await ask<Changes>({ method: "GET", path: `${changesAfter(after, chat)}${whole && after ? "&whole=true" : ""}`, once: whole && after > 0 });
      } catch (error) {
        if (!after || !refusedWith(error, "resync")) throw error;
        // What was deleted meanwhile is not told any more.
        after = 0;
        whole = true;
        instead = [];
        continue;
      }
      after = page.cursor;
      instead?.push(page);
      if (instead && page.more) continue;
      // The pages and how far they go are kept as one, and only on top of what they were asked for.
      const taken = await step(async (now) => {
        if (await readTo(chat, now) !== from) return false;
        if (instead) {
          await empty(chat, now);
          // The list went with it, whatever was asked for.
          covered = undefined;
          epoch += 1;
        }
        // First of all that is written here: an app that ends in the middle then finds that it is not whole.
        if (chat && chat !== ALL) await now.removeItem(sumAt(chat));
        for (const one of instead ?? [page]) await take(one, now, one === page && !page.more && Boolean(chat) && chat !== ALL);
        // One that the service has was not deleted, whatever is missing here.
        if (chat && !page.more && !page.inventory) await tidy(chat, now);
        await now.setItem(cursorAt(chat), String(after));
        if (page.sum) await now.setItem(sumAt(), page.sum);
        if (!chat || chat === ALL) covered = !instead && covered !== undefined && from <= covered ? Math.max(covered, after) : undefined;
        else if (page.inventory) {
          await noteSum(page.inventory, now);
          return await keptChat(chat, now) && await isWhole(chat, now) ? true : "partial";
        } else if (!page.more && await keptChat(chat, now)) return "partial";
        return true;
      });
      if (instead) keys.clear();
      if (taken === "partial" && !whole) await reread(chat);
      if (taken && !page.more) return;
      if (!taken) {
        // Another tab was quicker, so this one goes on from there.
        after = await readTo(chat);
        whole = !after;
        instead = undefined;
      }
      from = after;
    }
  };
  /** Whether this tab has read the list at the service. */
  let asked = false;
  /** Whether that was told with the changes. */
  let heard = false;
  /** One after another, as each writes the copy. */
  let pulls = Promise.resolve();
  const sync = (chat?: string) => {
    const pulled = pulls.then(() => pull(chat)).then(() => { asked ||= !chat || chat === ALL; });
    pulls = pulled.catch(() => {});
    return pulled;
  };
  /** The copy will do when the service cannot be asked, as far as there is one. Tells why it could not be. */
  const syncIfPossible = async (chat?: string): Promise<{ failure?: unknown }> => {
    try {
      await sync(chat);
      return {};
    } catch (error) {
      if (shutOut(error) || !(chat && chat !== ALL ? await keptChat(chat) : await hasList(copy))) throw error;
      return { failure: error };
    }
  };
  /** Looks at the list in the copy. Another read may have put none in its place meanwhile: then it is read again. */
  const look = async <T>(at: (now: ManyValues) => Promise<T>): Promise<T> => {
    for (;;) {
      const seen = await step(async (now) => (await now.getItems([cursorAt(), cursorAt(ALL)])).some(isCursor) ? { value: await at(now) } : undefined);
      if (seen) return seen.value;
      await sync();
    }
  };
  /** What the copy has of these chats, and which of them are not whole. */
  const seen = (chats: readonly string[]) => step(async (now) => {
    const abouts = await now.getItems(chats.map(chatAt));
    const records = await now.entriesOf(...chats.map((chat) => recordAt(chat)));
    const sums = await now.getItems(chats.map(sumAt));
    const content = new Map<string, [string, number][]>(chats.map((chat) => [chat, []]));
    for (const [key, value] of records) {
      const [, chat, id] = key.split("/") as [string, string, string];
      content.get(chat)!.push([id, recordIn(value)!.revision]);
    }
    // One of which nothing is here was deleted, or never was.
    const partial = new Set(chats.filter((chat, at) => abouts[at] ? sums[at] !== sumOf(content.get(chat)!) : content.get(chat)!.length));
    return { abouts, records, partial };
  });

  // --- Keys ---
  const keys = new Map<string, Promise<Bytes>>();
  /** Keys of chats that the service does not know yet, or did not confirm. */
  const made = new Map<string, WrappedKey>();
  /** `about`: what the copy has of the chat, for who has read it. */
  const knownKey = async (chat: string, about?: Partial<WrappedKey>): Promise<Bytes | undefined> => {
    let key = keys.get(chat);
    if (!key) {
      const wrapped = (about ?? await keptChat(chat))?.wrapped_key ?? made.get(chat)?.wrapped_key;
      if (!wrapped) return undefined;
      const opening = key = unwrapChatKey(account, chat, wrapped);
      keys.set(chat, opening);
      // The next pull may bring another wrap: the copy has the old ones after a change of the account key.
      opening.catch(() => { if (keys.get(chat) === opening) keys.delete(chat); });
    }
    return key;
  };
  const makeKey = async (chat: string): Promise<Bytes> => {
    const raw = randomBytes(32);
    made.set(chat, { wrapped_key: await wrapChatKey(account, chat, raw), key_version: account.version });
    keys.set(chat, Promise.resolve(raw));
    return raw;
  };
  /** The chat's key, with the chat made at the service if there is none. */
  const keyFor = async (chat: string): Promise<Bytes> => {
    const key = await knownKey(chat) ?? await makeKey(chat);
    const fresh = made.get(chat);
    if (!fresh) return key;
    try {
      await send({ method: "PUT", path: `/v1/chats/${chat}`, body: fresh });
      await step(async (now) => {
        if (await keptChat(chat, now) || !await keepChat({ id: chat, ...fresh }, now)) return;
        // Nothing can be in it yet.
        await now.setItem(sumAt(chat), sumOf([]));
      });
      made.delete(chat);
      return key;
    } catch (error) {
      if (!refusedWith(error, "conflict")) throw error;
      // Another device made it first, as both may for the settings.
      made.delete(chat);
      keys.delete(chat);
      await sync(chat);
      const theirs = await knownKey(chat);
      if (!theirs) throw error;
      return theirs;
    }
  };

  // --- Records ---
  const place = (chat: string, record: string, revision: number) => ({ vault, chat, record, revision });
  const open = async (chat: string, id: string, { revision, ciphertext }: { revision: number; ciphertext: string }, about?: Partial<WrappedKey>): Promise<ChatRecord> => {
    if (!ciphertext) throw new Error("The record is damaged.");
    // Again after a failure: the wrap for a new account key may have come while the old one was tried.
    const key = await knownKey(chat, about).catch(() => knownKey(chat));
    if (!key) throw new Error("The chat has no key.");
    return { chat, id, revision, data: fromUtf8(await cipher.openRecord(key, place(chat, id, revision), fromBase64(ciphertext))) };
  };
  /** A note, which may have a key of its own before it: wrapped with the account key, and after a change of that with those before too. */
  const openNote = async (chat: string, noted: string): Promise<string> => {
    const { wraps, ciphertext } = inNote(noted);
    if (!wraps.length) return (await open(chat, chat, { revision: NOTE, ciphertext })).data;
    return fromUtf8(await cipher.openRecord(await ownKey(account, chat, wraps), place(chat, chat, NOTE), fromBase64(ciphertext)));
  };
  /** All that the service has of a chat, or of the list, whatever is in the copy. */
  const pagesOf = async (chat?: string): Promise<Changes[]> => {
    const pages: Changes[] = [];
    do {
      const after = pages.at(-1)?.cursor ?? 0;
      pages.push(await ask<Changes>({ method: "GET", path: `${changesAfter(after, chat)}${after ? "&whole=true" : ""}`, once: after > 0 }));
    } while (pages.at(-1)!.more);
    return pages;
  };
  /** What the copy has of a chat, or of the list. */
  const entriesIn = async (chat: string | undefined, now: ManyValues): Promise<[key: string, value: string][]> => {
    if (chat) return now.entriesOf(recordAt(chat));
    const chats = await now.entriesOf(chatAt(""));
    const at = chats.map(([key]) => key.slice(chatAt("").length)).map((id) => recordAt(id, id));
    const heads = await now.getItems(at);
    return [...chats, ...at.flatMap((key, place): [string, string][] => heads[place] == null ? [] : [[key, heads[place]!]])];
  };
  /** Puts what the service has of a chat, or of the list, in the place of what is here. What was written here meanwhile stays. */
  const reread = async (chat?: string): Promise<void> => {
    const before = new Map(await step((now) => entriesIn(chat, now)));
    const pages = await pagesOf(chat);
    const last = pages.at(-1)!;
    await step(async (now) => {
      const there = new Set<string>();
      await now.removeItem(sumAt(chat));
      // The number of a chat is greater than those of its records, so it may come pages later.
      for (const about of pages.flatMap(({ chats }) => chats)) {
        if (about.deleted) await forget(about.id, now, true);
        else if (await keepChat(about, now, true)) there.add(chatAt(about.id));
      }
      for (const { id, chat_id, revision, ciphertext } of pages.flatMap(({ records }) => records)) {
        const key = recordAt(chat_id, id);
        if (!ciphertext || !await keptChat(chat_id, now)) continue;
        there.add(key);
        const here = await now.getItem(key) ?? undefined;
        // What was there before the service was asked is no newer, whatever it says.
        if (here !== before.get(key) && recordIn(here)!.revision > revision!) continue;
        if (id === chat_id) touched.add(id);
        await now.setItem(key, `${revision} ${ciphertext}`);
      }
      for (const [key, value] of before) {
        if (there.has(key) || await now.getItem(key) !== value) continue;
        if (key.startsWith(chatAt(""))) await forget(key.slice(chatAt("").length), now);
        else await now.removeItem(key);
      }
      if (chat && !last.inventory) await forget(chat, now);
      const cursor = await now.getItem(cursorAt(chat));
      if (!isCursor(cursor) || Number(cursor) < last.cursor) await now.setItem(cursorAt(chat), String(last.cursor));
      if (chat && last.inventory && await keptChat(chat, now)) await noteSum(last.inventory, now);
      if (!chat && last.sum) await now.setItem(sumAt(), last.sum);
      if (!chat) covered = undefined;
    });
    if (chat) keys.delete(chat);
    else keys.clear();
  };
  /** Chats whose copy was damaged and is read again. Once: what the service has may be no better. */
  const mended = new Map<string, Promise<void>>();
  const mend = (chat: string): Promise<void> => {
    const known = mended.get(chat);
    if (known) return known;
    const mending = reread(chat);
    mended.set(chat, mending);
    mending.catch(() => mended.delete(chat));
    return mending;
  };
  /** As `open`, for what the copy has. If it is damaged there, it is read from the service again. */
  const openKept = async (chat: string, id: string, record: { revision: number; ciphertext: string }, about?: Partial<WrappedKey>): Promise<ChatRecord> => {
    try {
      return await open(chat, id, record, about);
    } catch (error) {
      await mend(chat).catch(() => { throw error; });
      return open(chat, id, await kept(chat, id) ?? record);
    }
  };
  const seal = async (key: Bytes, { chat, id, revision, data }: ChatRecord) =>
    ({ revision, ciphertext: toBase64(await cipher.sealRecord(key, place(chat, id, revision), utf8(data))) });
  /** Throws `RevisionConflict` for a refusal that says what is stored. */
  const refused = async (chat: string, error: unknown): Promise<never> => {
    const current: WireRecord | undefined = refusedWith(error, "conflict") ? error.answer.current : undefined;
    if (!current?.ciphertext) throw error;
    const stored = { id: current.id, revision: current.revision!, ciphertext: current.ciphertext };
    await step((now) => keepAll(chat, [stored], now));
    throw new RevisionConflict(await open(chat, stored.id, stored));
  };

  /** What the copy has of a chat for the list. */
  interface KeptHead {
    chat: string;
    about: Omit<WireChat, "id" | "deleted">;
    record: ReturnType<typeof recordIn>;
    waiting: Waiting | undefined;
  }
  /** Of all chats, or of these. */
  const heads = async (now: ManyValues, only?: readonly string[]): Promise<KeptHead[]> => {
    const [chats, notes] = await Promise.all([
      only ? now.getItems(only.map(chatAt)).then((kept) => only.flatMap((chat, at): [string, string][] => kept[at] ? [[chatAt(chat), kept[at]]] : [])) : now.entriesOf(chatAt("")),
      now.entriesOf(WAITING),
    ]);
    const waiting = new Map(notes.map(([key, note]): [string, Waiting] => [key.slice(WAITING.length), JSON.parse(note)]));
    const ids = chats.map(([key]) => key.slice(chatAt("").length));
    const records = await now.getItems(ids.map((chat) => recordAt(chat, chat)));
    return ids.map((chat, at) => ({ chat, about: JSON.parse(chats[at]![1]), record: recordIn(records[at]), waiting: waiting.get(chat) }));
  };
  const headOf = async ({ chat, about, record, waiting }: KeptHead): Promise<ChatHead | undefined> => {
    if (!record) return undefined;
    // One that does not open is counted as unreadable by whoever reads its data.
    const head = await open(chat, chat, record, about).catch((): ChatRecord => ({ chat, id: chat, revision: record.revision, data: "" }));
    const binnedUntil = waiting?.to === "restore" ? undefined : timeOf(about.binned_until) ?? (waiting?.to === "bin" ? waiting.at + BIN : undefined);
    return { ...head, binnedUntil, deleteAt: timeOf(about.delete_at), state: about.seq || undefined, epoch, ...waiting?.to === "remove" && { waits: true } };
  };

  /** The same for several. With `online`, what is damaged here is read from the service again. */
  const headsOf = async (found: readonly KeptHead[], online: boolean) => {
    const read = await Promise.all(found.map(headOf));
    const damaged = online ? read.flatMap((head, at) => head && !head.data ? at : []) : [];
    if (damaged.length <= MENDS) {
      await Promise.all(damaged.map(async (at) => {
        const { chat, about, record } = found[at]!;
        const { data, revision } = await openKept(chat, chat, record!, about).catch(() => read[at]!);
        read[at] = { ...read[at]!, data, revision };
      }));
    }
    return read;
  };

  // --- Changes that the service does not have yet ---
  /** No record has the revision 0, so a note never passes for one. */
  const NOTE = 0;

  // --- Deletions ---
  /** Chats that were not deleted, as they had changed since the user was asked. */
  const cameBack = new Set<string>();
  /** Those of them that nobody was told of yet: the chat may look just as it did when it was told of last. */
  const backUntold = new Set<string>();
  /** What is written to a chat goes before its deletion. */
  const before = new Map<string, Promise<unknown>>();
  /** Notes it in place of what waited before, from which moment on it holds here, and has it done. */
  const note = async (chat: string, to: Waiting["to"], after?: Promise<unknown>, more?: Pick<Waiting, "kind" | "state" | "any">): Promise<Waiting> => {
    cameBack.delete(chat);
    const writing = after?.catch(() => {});
    if (writing) {
      before.set(chat, writing);
      void writing.then(() => {
        if (before.get(chat) === writing) before.delete(chat);
        deliverSoon(chat);
      });
    }
    const waiting = await step(async (now) => {
      const earlier = await waitingOf(now, chat);
      if (earlier?.to === "remove" || earlier?.to === to) return earlier;
      const next: Waiting = { to, at: Date.now(), ...more };
      touched.add(chat);
      await now.setItem(WAITING + chat, JSON.stringify(next));
      return next;
    });
    deliverSoon(chat);
    // It would be forgotten with the page, so it only counts once the service has it.
    if (to !== "restore" && copy.unkept?.(WAITING + chat)) {
      await writing;
      await delivered(chat);
      if (await stillWaits(chat, waiting, copy) && !(await waitingOf(copy, chat))?.done) {
        // The chat goes back to the list. One deleted for good is tried again as long as the page is open.
        if (to === "bin") await step(async (now) => { touched.add(chat); await now.removeItem(WAITING + chat); });
        throw failure ?? new Unanswered();
      }
    }
    return waiting;
  };
  /** Whether what waits for a chat is still the same: the user may have changed their mind meanwhile. */
  const stillWaits = async (chat: string, { to, at }: Waiting, now: KeyValues) => {
    const current = await waitingOf(now, chat);
    return current?.to === to && current.at === at;
  };
  /** Deletes a chat if the service has it as the person was shown it. Otherwise it is back in the list. */
  const erased = async (chat: string, waiting: Waiting) => {
    let state = nowAfter(chat, waiting.state ?? 0);
    for (;;) {
      try {
        await send({ method: "DELETE", path: `/v1/chats/${chat}?state=${state}` });
        break;
      } catch (error) {
        const now: number | undefined = refusedWith(error, "conflict") ? error.answer.chat?.state : undefined;
        if (now === undefined) throw error;
        if (waiting.any) {
          state = now;
          continue;
        }
        // As it is now: the next question is about that.
        await sync();
        return step(async (values) => {
          if (!await stillWaits(chat, waiting, values)) return;
          touched.add(chat);
          cameBack.add(chat);
          backUntold.add(chat);
          await values.removeItem(WAITING + chat);
        });
      }
    }
    await step(async (values) => {
      // The changes told of it before the answer came, and nobody would take away another note.
      if (!await stillWaits(chat, waiting, values)) return;
      await values.setItem(WAITING + chat, JSON.stringify({ ...waiting, state, done: true }));
      await forget(chat, values, true);
    });
  };
  const deliver = (chat: string) => copy.alone(chat, async () => {
    const waiting = await waitingOf(copy, chat);
    // What is written to it goes first, and then it is looked at again.
    if (!waiting || waiting.done || before.has(chat)) return;
    if (offered.oldChats && waiting.to !== "restore" && !waiting.any) {
      // Until delivery the encrypted head stays in the copy. A resync may have cleared the copy.
      const local = await kept(chat, chat);
      const record = local ? await openKept(chat, chat, local) : await storage.record(chat, chat);
      if (record) {
        let head: Head | undefined;
        try { head = decode<Head>(record.data); } catch { /* An unknown record has no import identity we can use. */ }
        if (head && isChat(head) && head.imported?.from === "RedPill") await rememberRemoval(storage, { ...head, id: chat, messages: [] });
      }
      if (!await stillWaits(chat, waiting, copy)) return;
    }
    if (waiting.to === "remove") return erased(chat, waiting);
    try {
      const now = await ask<WireChat & { before: number }>({ method: waiting.to === "bin" ? "PUT" : "DELETE", path: `/v1/chats/${chat}/bin` });
      await step(async (values) => {
        const same = await stillWaits(chat, waiting, values);
        await noteStep(chat, { before: now.before, state: now.seq! }, values);
        await keepChat(now, values);
        if (same) await values.removeItem(WAITING + chat);
      });
    } catch (error) {
      if (!refusedWith(error, "notFound")) throw error;
      await step(async (values) => {
        await forget(chat, values, true);
        await values.removeItem(WAITING + chat);
      });
    }
  });
  /** The chats to be looked at, and those whose answer this tab waits for: a slow one keeps no other from its turn. */
  const due = new Set<string>();
  const busy = new Set<string>();
  /** Why the last one that failed did. */
  let failure: unknown;
  /** Who waits for the end of a delivery. */
  const listeners: (() => void)[] = [];
  const goOn = () => {
    for (const chat of due) {
      if (busy.size >= DELIVERIES) return;
      if (busy.has(chat)) continue;
      due.delete(chat);
      busy.add(chat);
      void deliver(chat).catch((error) => {
        failure = error;
        // Without a connection the others wait for the next look for changes too, but not what was pressed for this one meanwhile.
        if (error instanceof Unanswered || shutOut(error)) for (const other of due) if (other !== chat) due.delete(other);
      }).then(() => {
        busy.delete(chat);
        goOn();
        for (const listener of listeners.splice(0)) listener();
      });
    }
  };
  const deliverSoon = (chat: string) => {
    due.add(chat);
    goOn();
  };
  const deliverAll = async () => {
    for (const { chat } of await allWaiting(copy)) deliverSoon(chat);
  };
  /** Waits until this tab has tried it: for one chat, or for all. */
  const delivered = async (chat?: string) => {
    while (chat ? due.has(chat) || busy.has(chat) : before.size || due.size || busy.size) await new Promise<void>((resolve) => { listeners.push(resolve); });
  };

  const allDelivered = async () => {
    await deliverAll();
    await delivered();
    if ((await allWaiting(copy)).length) throw failure ?? new Unanswered();
    return new Set(cameBack);
  };

  /** What this tab last told of each chat. */
  let told: Map<string, string> | undefined;
  /** The chats that had a note then. Another tab may have made it, or taken it back. */
  let noted: readonly string[] = [];
  const stateOf = ({ about, record, waiting }: KeptHead) => JSON.stringify([about, record?.revision, waiting?.to, epoch]);
  /** What the sum of the list is over, as this tab last saw it: so it knows whether the list is whole without reading all of it again. */
  let listed = new Map<string, string>();
  interface Found { found: KeptHead[]; only?: readonly string[]; isWhole: boolean; /** Nobody has said what the list is since something in it was changed here. */ isChanged: boolean }
  /** The chats that may not be as this tab last told them, of `only` these if those are all that can have changed. Or `all` of them. */
  const lookForNews = async (now: ManyValues, all = false): Promise<Found> => {
    const cursor = await readTo(undefined, now);
    const notes = (await now.keysOf(WAITING)).map((key) => key.slice(WAITING.length));
    const only = !all && told && covered === cursor ? [...new Set([...touched, ...noted, ...notes])] : undefined;
    // From here on they are told of, or all are looked at again.
    touched = new Set();
    noted = notes;
    covered = undefined;
    const found = await heads(now, only);
    const sum = await now.getItem(sumAt());
    covered = cursor;
    if (only) for (const chat of only) listed.delete(chat);
    else listed = new Map();
    for (const { chat, about, record } of found) listed.set(chat, `${about.seq ?? 0} ${record?.revision ?? 0}`);
    return { found, only, isWhole: sum === sumOf(listed), isChanged: sum === CHANGED };
  };
  /** How far the list was read when it was last read again from the start: if it is not whole then, that would not help either. */
  let listRead: number | undefined;
  /** The list as the copy has it. With `online`, one that is not whole is read again from the start. */
  const lookAtList = async (online: boolean, all = false): Promise<Found> => {
    let seen = await look((now) => lookForNews(now, all));
    for (let tries = 1; online && !seen.isWhole && tries <= 3; tries++) {
      // First only what is new: something may just have been written here.
      try {
        if (tries === 1 || seen.isChanged) await sync();
        else if (listRead === await readTo()) break;
        else {
          await reread();
          listRead = await readTo();
        }
      } catch (error) {
        if (shutOut(error)) throw error;
        // It is not whole, and whoever asked for it is told.
        break;
      }
      // All of it: what the look before found would be missing now.
      seen = await look((now) => lookForNews(now, true));
    }
    return seen;
  };
  /** What is not as this tab last told it, whoever changed it. */
  const news = async (online = false): Promise<HeadChange[]> => {
    const before = told ?? new Map<string, string>();
    const { found, only } = await lookAtList(online);
    const here = new Map(found.map((one) => [one.chat, stateOf(one)]));
    const gone = (only ?? [...before.keys()]).filter((chat) => before.has(chat) && !here.has(chat));
    const other = found.filter((one) => before.get(one.chat) !== here.get(one.chat) || backUntold.has(one.chat));
    const read = await headsOf(other, online);
    const changed = other.map((one, at): HeadChange =>
      ({ chat: one.chat, head: read[at], ...backUntold.delete(one.chat) && { back: true } }));
    told = only ? new Map([...before, ...here]) : here;
    for (const chat of gone) told.delete(chat);
    // One just made gets its first record in a moment.
    for (const { chat, head } of changed) if (!head) told.delete(chat);
    // One that was told of before, and that nothing describes any more, is out of the list. That is no word that it was deleted.
    return [...changed.filter(({ chat, head }) => head || before.has(chat)).map((one) => one.head ? one : { ...one, lost: true as const }), ...gone.map((chat) => ({ chat }))];
  };

  /** A blob as it is stored, or nothing. */
  const fetchBlob = async (chat: string, id: string): Promise<Bytes | undefined> => {
    try {
      return await readAll((await service.open({ method: "GET", path: `/v1/chats/${chat}/blobs/${id}`, binary: true })).body);
    } catch (error) {
      if (refusedWith(error, "notFound")) return undefined;
      throw error;
    }
  };
  /** Returns what is stored, unless an earlier try arrived. Its nonce was another one. */
  const storeBlob = async (chat: string, id: string, content: Bytes): Promise<Uint8Array | undefined> => {
    const sealed = await cipher.sealBlob(await keyFor(chat), { vault, chat, blob: id }, content);
    try {
      await send({ method: "PUT", path: `/v1/chats/${chat}/blobs/${id}`, body: sealed });
      return sealed;
    } catch (error) {
      if (refusedWith(error, "conflict")) return undefined;
      throw error;
    }
  };

  const storage: VaultChats = {
    async heads(here) {
      const { failure } = here ? { failure: undefined } : await syncIfPossible();
      const first = !told;
      const { found, isWhole } = here ? await step((now) => lookForNews(now, true)) : await lookAtList(!failure, true);
      if (first && !told) told = new Map(found.map((one) => [one.chat, stateOf(one)]));
      // What changed since it was told of is still to be told.
      else covered = undefined;
      const read: ReadHeads = (await headsOf(found, !here)).filter((head) => head !== undefined);
      return Object.assign(read, !isWhole && { partial: true as const });
    },
    async changes() {
      void deliverAll().catch(() => {});
      // Before the copy is looked at: another request may read the list meanwhile, and what that brought is told the next time.
      const since = asked;
      const here = await hasList(copy) ? await news() : [];
      if (here.length) {
        heard ||= since;
        return { changes: here, heard: since };
      }
      if (!heard) {
        // The list was shown as this device had it. What is newer is not waited for.
        if (!asked) await sync();
        const changes = await news(true);
        heard = true;
        return { changes, heard };
      }
      // The answer only says that there is something. Other requests may have brought newer data meanwhile.
      const after = await readTo();
      await send({ method: "GET", path: `${changesAfter(after)}&wait=${WAIT}` }).catch((error) => {
        if (!refusedWith(error, "resync")) throw error;
      });
      await sync();
      return { changes: await news(true), heard };
    },
    sync,
    idFor: (name) => idFrom(account, name),
    slots: () => look(chatsIn),
    async capacity() {
      const info = await ask<{ id: string; stored_bytes: number; limits: { vault_bytes: number } }>({ method: "GET", path: "/v1/vault" });
      const bytes = info.limits.vault_bytes - info.stored_bytes;
      if (info.id !== vault || !Number.isSafeInteger(bytes)) throw new ChatError("invalidRequest", "Invalid vault limits.");
      const deleted = new Set<string>();
      let cursor = 0;
      for (;;) {
        const page = await ask<Changes>({ method: "GET", path: changesAfter(cursor) + "&whole=true" });
        for (const chat of page.chats) if (chat.deleted) deleted.add(chat.id);
        if (!page.more) return { bytes, deleted: deleted.size };
        cursor = page.cursor;
      }
    },
    reserve: async (chat) => { await keyFor(chat); },
    async stored(chat) {
      const pages = await pagesOf(chat);
      const about = pages.flatMap(({ chats }) => chats).findLast(({ id, deleted }) => id === chat && !deleted);
      const records = pages.flatMap(({ records }) => records).filter(({ deleted }) => !deleted);
      return Promise.all(records.map(({ id, revision, ciphertext }) => {
        if (!revision || !ciphertext) throw new ChatError("invalidRequest", "Incomplete record.");
        return open(chat, id, { revision, ciphertext }, about);
      }));
    },
    async storedBlob(chat, id) {
      const [key, sealed] = [await knownKey(chat), await fetchBlob(chat, id)];
      return key && sealed && fromUtf8(await cipher.openBlob(key, { vault, chat, blob: id }, sealed));
    },
    deliver: deliverAll,
    delivered: allDelivered,
    async gone(chats) {
      // In this order one that is deleted or brought back in between is in one of them.
      const inventory = async () => (await ask<{ chats: Inventory[] }>({ method: "GET", path: "/v1/inventory" })).chats;
      const before = await inventory();
      const { chats: hidden } = await ask<WireRemoved>({ method: "GET", path: "/v1/removed" });
      const there = new Set([...before, ...hidden, ...await inventory()].map(({ id }) => id));
      return chats.filter((chat) => !there.has(chat));
    },
    async records(chats, known = () => 0, here) {
      // Not with a request for each.
      let { failure } = here ? { failure: undefined } : await syncIfPossible(chats.length === 1 ? chats[0] : ALL);
      let found = await seen(chats);
      try {
        if (!here && !failure && chats.length > 1 && found.partial.size) {
          // The pages of all chats do not say what each is to have.
          const { chats: there } = await ask<{ chats: Inventory[] }>({ method: "GET", path: "/v1/inventory" });
          await step(async (now) => {
            const kept = await now.getItems(there.map(({ id }) => chatAt(id)));
            for (const [at, one] of there.entries()) if (kept[at]) await noteSum(one, now);
          });
          found = await seen(chats);
        }
        // What is not whole by now is read for itself, from the start if it must be.
        for (let tries = 1; !here && !failure && found.partial.size && tries <= 2; tries++) {
          for (const chat of found.partial) await sync(chat);
          found = await seen(chats);
        }
      } catch (error) {
        if (shutOut(error)) throw error;
        // What is here has to do, as without a connection from the start.
        failure = error;
        found = await seen(chats);
      }
      const abouts = new Map(chats.map((chat, at) => { const about = found.abouts[at]; return [chat, about ? JSON.parse(about) : undefined]; }));
      const records: ReadRecords = await Promise.all(found.records.flatMap(([key, value]) => {
        const [, chat, id] = key.split("/") as [string, string, string];
        const record = recordIn(value)!;
        return !record.revision || record.revision > known(id) ? [(here ? open : openKept)(chat, id, record, abouts.get(chat))
          // As with a head: it must not keep the other chats from being read.
          .catch((): ChatRecord => ({ chat, id, revision: record.revision, data: "" }))] : [];
      }));
      return Object.assign(records, { partial: found.partial, failure });
    },
    readTo,
    async record(chat, id) {
      await sync(chat);
      const record = await kept(chat, id);
      return record && openKept(chat, id, record);
    },
    async write(record) {
      const { chat, id } = record;
      const sealed = await seal(await keyFor(chat), record);
      try {
        const done = await ask<{ before: number; state: number }>({ method: "PUT", path: `/v1/chats/${chat}/records/${id}`, body: sealed });
        await step(async (now) => {
          await keepAll(chat, [{ id, ...sealed }], now);
          await noteStep(chat, done, now);
        });
      } catch (error) {
        return refused(chat, error);
      }
    },
    async note(chat, join) {
      const at = NOTED + chat;
      for (;;) {
        const there = await copy.getItem(at);
        // Before the first settings are stored they have no key, so their note brings its own.
        const own = chat === vault && !await keptChat(chat) ? randomBytes(32) : undefined;
        const key = own ?? await knownKey(chat);
        if (!key) return false;
        let known: string | undefined;
        try {
          known = there === null ? undefined : await openNote(chat, there);
        } catch {
          // Nobody knows what it says, so it is kept, and is no reason to lose the next one. Where one is kept already, nothing takes the place of either.
          if (!await step(async (now) => await now.getItem(at) === there && await now.getItem(ASIDE + chat) === null
            && (await now.setItem(ASIDE + chat, there!), await now.removeItem(at), true))) {
            if (await copy.getItem(at) === there) return false;
          }
          continue;
        }
        const data = join(known);
        const next = data === undefined ? undefined
          : (own ? `${await wrapChatKey(account, chat, own)} ` : "") + (await seal(key, { chat, id: chat, revision: NOTE, data })).ciphertext;
        const done = await step(async (now) => {
          // Another tab noted something meanwhile, which is to be joined too.
          if (await now.getItem(at) !== there) return undefined;
          if (next === undefined) await now.removeItem(at);
          else if (own || await keptChat(chat, now)) await now.setItem(at, next);
          else return false;
          return true;
        });
        if (done !== undefined) return done && !copy.unkept?.(at);
      }
    },
    async asideNotes() {
      const aside = await copy.entriesOf(ASIDE);
      let left = 0;
      for (const [key, noted] of aside) {
        const chat = key.slice(ASIDE.length);
        const opens = await openNote(chat, noted).then(() => true, () => false);
        // It may open by now: with the key of the chat, or after a change of the account key.
        if (!opens || !await step(async (now) => await now.getItem(NOTED + chat) === null && (await now.setItem(NOTED + chat, noted), await now.removeItem(key), true))) left += 1;
      }
      return left;
    },
    async noted(only) {
      const found = await step(async (now) => {
        const here = new Set(await chatsIn(now));
        const all = (await now.entriesOf(NOTED + (only ?? ""))).map(([key, ciphertext]) => ({ chat: key.slice(NOTED.length), ciphertext }));
        // Deleted while this device was away, if this is all of the list: else the chat may only be missing here.
        const isAll = await now.getItem(sumAt()) === sumOf((await heads(now)).map(({ chat, about, record }) => [chat, `${about.seq ?? 0} ${record?.revision ?? 0}`]));
        for (const { chat } of all) if (isAll && !here.has(chat) && chat !== vault) await now.removeItem(NOTED + chat);
        return all.filter(({ chat }) => here.has(chat) || chat === vault);
      });
      const read = await Promise.all(found.map(({ chat, ciphertext }) =>
        openNote(chat, ciphertext).then((data): [string, string][] => [[chat, data]], () => [])));
      return new Map(read.flat());
    },
    async readBlob(chat, id) {
      const key = await knownKey(chat);
      if (!key) return undefined;
      const openBlob = async (sealed: Bytes) => fromUtf8(await cipher.openBlob(key, { vault, chat, blob: id }, sealed));
      const here = await copy.getItem(blobAt(chat, id));
      // One that is damaged here is read again.
      const whole = here === null ? undefined : await (async () => openBlob(fromBase64(here)))().catch(() => undefined);
      if (whole !== undefined) return whole;
      const sealed = await fetchBlob(chat, id);
      if (!sealed) return undefined;
      await copy.setItem(blobAt(chat, id), toBase64(sealed));
      return openBlob(sealed);
    },
    async writeBlob(chat, id, data) {
      const sealed = await storeBlob(chat, id, utf8(data));
      if (sealed) await copy.setItem(blobAt(chat, id), toBase64(sealed));
    },
    async readFile(chat, id) {
      const [key, sealed] = [await knownKey(chat), await fetchBlob(chat, id)];
      return key && sealed && new Uint8Array(await cipher.openBlob(key, { vault, chat, blob: id }, sealed));
    },
    async sendRunFile(run, chat, { id, data }, signal) {
      const key = await knownKey(chat);
      if (!key) throw new ChatError("notFound", "The computer is gone.");
      const sealed = await cipher.sealBlob(key, { vault, chat, blob: id }, data);
      signal.throwIfAborted();
      await send({ method: "PUT", path: `/v1/runs/${run}/files/${id}`, body: sealed, signal });
    },
    async removeBlob(chat, id) {
      await send({ method: "DELETE", path: `/v1/chats/${chat}/blobs/${id}` });
      await copy.removeItem(blobAt(chat, id));
    },
    async erase(chat, { state, messages, images, compactions }) {
      const key = await keyFor(chat);
      const shells = await Promise.all(messages.map(async (message) => ({ id: message.id, ...await seal(key, message) })));
      try {
        await send({
          method: "POST", path: `/v1/chats/${chat}/erase`,
          // A pending deletion can precede the head of a new copy. The chat itself already has a state.
          body: { state: nowAfter(chat, state ?? (await keptChat(chat))?.seq ?? 0), messages: shells, blobs: images, compactions },
        });
      } catch (error) {
        return refused(chat, error);
      }
      await step((now) => along(chat, now, async () => {
        for (const shell of shells) await keep(chat, shell, now);
        for (const id of compactions) await now.removeItem(recordAt(chat, id));
      }));
      for (const id of images) await copy.removeItem(blobAt(chat, id));
    },
    async bin(chat, after) {
      const { at } = await note(chat, "bin", after);
      return at + BIN;
    },
    async restore(chat) {
      await note(chat, "restore");
      // Without a connection it waits.
      await delivered(chat);
      if (!await keptChat(chat)) throw new ChatError("notFound", "The chat was deleted for good.");
    },
    async setDeleteDates(dates) {
      const set: DeleteDate[] = [];
      const fit = await Promise.all(dates.map(async ({ chat, deleteAt, state }) => ({ id: chat, state: state ?? (await keptChat(chat))?.seq ?? 0, delete_at: dateOf(deleteAt) })));
      for (let from = 0; from < fit.length; from += DATES) {
        const chats = fit.slice(from, from + DATES);
        const now = await ask<{ chats: Omit<typeof chats[number], "state">[] }>({ method: "POST", path: "/v1/chats/delete-at", body: { chats } });
        await step(async (to) => {
          await to.getItems(now.chats.flatMap(({ id }) => [chatAt(id), WAITING + id]));
          for (const { id, delete_at } of now.chats) {
            const about = await keptChat(id, to);
            if (about) await keepChat({ ...about, id, delete_at }, to);
          }
        });
        for (const { id, delete_at } of now.chats) set.push({ chat: id, deleteAt: timeOf(delete_at) ?? null });
      }
      return set;
    },
    async remove({ chat, state, any }, after, kind) {
      await note(chat, "remove", after, { kind, state: state ?? (any && (await keptChat(chat))?.seq), any });
    },
    async removed() {
      const pages: WireRemoved[] = [];
      do pages.push(await ask<WireRemoved>({ method: "GET", path: `/v1/removed${pages.length ? `?before=${pages.at(-1)!.records.at(-1)!.n}` : ""}` }));
      while (pages.at(-1)!.more);
      const opened = async (key: Bytes | undefined, chat: string, id: string, { revision, ciphertext }: { revision?: number; ciphertext?: string }) =>
        key && revision && ciphertext ? cipher.openRecord(key, place(chat, id, revision), fromBase64(ciphertext)).then(fromUtf8).catch(() => undefined) : undefined;
      const chats = await Promise.all(pages[0]!.chats.map(async ({ id, removed_at, wrapped_key, ...head }) => {
        const key = await unwrapChatKey(account, id, wrapped_key).catch(() => undefined);
        return { chat: id, at: Date.parse(removed_at), head: head.revision ? await opened(key, id, id, head) ?? "" : undefined };
      }));
      const messages = await Promise.all(pages.flatMap(({ records }) => records).map(async ({ chat_id: chat, id, revision, ciphertext, removed_at }) =>
        ({ chat, id, revision, at: Date.parse(removed_at), data: await opened(await knownKey(chat).catch(() => undefined), chat, id, { revision, ciphertext }) ?? "" })));
      return { chats, messages, evicted: pages[0]!.evicted } satisfies Removed;
    },
    async bringBack(chat, images) {
      await send({ method: "POST", path: "/v1/removed", body: { chat, blobs: images } });
      await sync(images && chat);
    },
    async removing(kind, tried) {
      const those = async () => (await allWaiting(copy)).filter((waiting) => waiting.kind === kind);
      if (tried) for (const { chat } of await those()) await delivered(chat);
      const left = await those();
      return left.some(({ chat }) => copy.unkept?.(WAITING + chat)) ? "page" : left.length ? "kept" : undefined;
    },

    async sealTurn({ chat, reply, records, deleteAt, readTo }, append) {
      const key = await knownKey(chat) ?? await makeKey(chat);
      return {
        chat_id: chat, chat_key: toBase64(key), new_chat: made.get(chat), read_to: readTo,
        reply: { record_id: reply.id, parent_id: reply.parentId, created_at: reply.createdAt, base_revision: reply.baseRevision, append },
        records: await Promise.all(records.map(async (record) => ({ id: record.id, ...await seal(key, record) }))),
        delete_at: deleteAt === undefined ? undefined : dateOf(deleteAt),
      };
    },
    async keepTurn({ chat_id: chat, new_chat, records, reply, delete_at, chat_key }, run) {
      const { record_id: id, parent_id: parentId, created_at: createdAt } = reply;
      // A reload while offline needs the run id to show a pending Stop, even before the first event.
      const local = run && !reply.base_revision && await seal(fromBase64(chat_key), { chat, id, revision: 0, data: encodeMessage({
        id, parentId, createdAt, model: run.model, role: "assistant", status: "streaming", parts: [], responses: [],
        run: { id: run.id, at: run.at, cursor: 0, state: "open" },
      }) });
      await step(async (now) => {
        const about = await keptChat(chat, now) ?? new_chat;
        // Else another device deleted it meanwhile.
        if (about) await keepChat({ ...about, id: chat, ...(delete_at !== undefined && { delete_at }) }, now);
        await keepAll(chat, records, now);
        if (local && about && !await kept(chat, id, now)) await now.setItem(recordAt(chat, id), "pending " + local.ciphertext);
        // The first service revision is still to come.
        await now.removeItem(sumAt(chat));
      });
      made.delete(chat);
    },
    keyOf: (chat) => knownKey(chat).catch(async () => {
      await sync();
      return knownKey(chat);
    }),
    async wrapFor(next) {
      // The service wants the key of every chat it has, also of one whose deletion waits.
      await allDelivered();
      await sync();
      const live = await Promise.all((await look(chatsIn)).map(async (chat) => [chat, await wrapChatKey(next, chat, (await knownKey(chat))!)] as const));
      // What was deleted could not be brought back without it. One that does not open now would not open then.
      const { chats } = await ask<WireRemoved>({ method: "GET", path: "/v1/removed" });
      const removed = await Promise.all(chats.map(async ({ id, wrapped_key }) => unwrapChatKey(account, id, wrapped_key).then(async (raw) => [[id, await wrapChatKey(next, id, raw)] as const], () => [])));
      return Object.fromEntries([...live, ...removed.flat()]);
    },
  };
  return storage;
}
