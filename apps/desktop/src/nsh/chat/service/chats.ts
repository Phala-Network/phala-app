// The chats of one vault. The service holds them, and this device keeps a copy
// of the same ciphertext to read without a connection.
import { BIN, type ChatHead, type ChatRecord, type ChatStorage, type DeleteDate, type KeyValues, type HeadChange, type ManyValues, RevisionConflict, type SharedValues, staged } from "../engine/storage";
import { ChatError, type TurnStore } from "../engine/types";
import { type Bytes, fromBase64, fromUtf8, readAll, randomBytes, toBase64, utf8 } from "./bytes";
import { type RecordCipher, Unanswered } from "./channel";
import { type AccountKey, idFrom, unwrapChatKey, wrapChatKey } from "./keys";
import { refusedWith, shutOut, type VaultService } from "./service";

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
 * so that it holds after a restart, for every tab, and without a connection. It is done
 * whatever other devices did since: a person asked for it.
 */
interface Waiting {
  to: "remove" | "bin" | "restore";
  at: number;
  /** What was deleted, if it is no chat. */
  kind?: string;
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
/** There while the first read of it has not come to its end: what is here is then not all there is. */
const firstAt = (chat = "") => `first/${chat}`;
/** Whether a read of this chat, of `ALL` or of the list came to its end once, so that the copy can stand for what the service has. */
const isWhole = async (copy: KeyValues, chat?: string): Promise<boolean> =>
  (await Promise.all([chat, ALL].map(async (one) => isCursor(await copy.getItem(cursorAt(one))) && await copy.getItem(firstAt(one)) === null))).some(Boolean);
/** Whether the list was read into this copy before, so that it can be shown from there. */
export const hasList = (copy: ManyValues): Promise<boolean> => isWhole(copy);
/**
 * The settings that wait on this device before any are stored have a key of their own, wrapped with the account
 * key. Before another account key takes its place here, it is wrapped with that one too: the old wrap stays, for
 * an app that ends in between.
 */
export async function carryNote(copy: SharedValues, from: AccountKey, to: AccountKey): Promise<void> {
  const at = NOTED + from.vault;
  const noted = await copy.getItem(at);
  const wrapped = noted?.split(" ").at(-2);
  if (!noted || !wrapped) return;
  const next = `${await wrapChatKey(to, from.vault, await unwrapChatKey(from, from.vault, wrapped))} ${wrapped} ${noted.split(" ").at(-1)}`;
  await copy.together(async (now) => { if (await now.getItem(at) === noted) await now.setItem(at, next); });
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
  keepTurn(turn: SealedTurn): Promise<void>;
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
  const forget = async (chat: string, from: ManyValues) => {
    touched.add(chat);
    keys.delete(chat);
    for (const key of [cursorAt(chat), chatAt(chat), NOTED + chat, ...await from.keysOf(recordAt(chat), blobAt(chat))]) await from.removeItem(key);
  };
  const keptChat = async (chat: string, from: KeyValues = copy): Promise<Omit<WireChat, "id" | "deleted"> | undefined> => {
    const kept = await from.getItem(chatAt(chat));
    return kept === null ? undefined : JSON.parse(kept);
  };
  /**
   * Keeps what the service said of a chat, unless what is here is newer. A chat that is
   * not here although the list was read past this change was deleted since, and stays so.
   * Tells whether the chat is here.
   */
  const keepChat = async ({ id, seq = 0, wrapped_key, key_version, binned_until, delete_at }: Omit<WireChat, "deleted">, to: KeyValues): Promise<boolean> => {
    const here = await keptChat(id, to);
    if (here ? seq < (here.seq ?? 0) : seq > 0 && seq <= await readTo(undefined, to)) return Boolean(here);
    if ((await waitingOf(to, id))?.to === "remove") return false;
    touched.add(id);
    await to.setItem(chatAt(id), JSON.stringify({ seq, wrapped_key, key_version, binned_until, delete_at }));
    return true;
  };
  const chatsIn = async (values: ManyValues) => (await values.keysOf(chatAt(""))).map((key) => key.slice(chatAt("").length));
  /** One whose revision is damaged has the revision 0 and opens nowhere: it is read from the service again, and whatever comes from there takes its place. */
  const recordIn = (value: string | null | undefined) => {
    if (value == null) return undefined;
    const space = value.indexOf(" ");
    const revision = Number(value.slice(0, space));
    return space > 0 && Number.isSafeInteger(revision) && revision > 0 ? { revision, ciphertext: value.slice(space + 1) } : { revision: 0, ciphertext: "" };
  };
  const kept = async (chat: string, id: string, from: KeyValues = copy) => recordIn(await from.getItem(recordAt(chat, id)));
  /** A page of changes may be older than what this device wrote meanwhile. */
  const keep = async (chat: string, { id, revision, ciphertext }: Sealed, to: KeyValues) => {
    if (id === chat) touched.add(chat);
    if (((await kept(chat, id, to))?.revision ?? 0) < revision) await to.setItem(recordAt(chat, id), `${revision} ${ciphertext}`);
  };
  /** Keeps what this device wrote, or was told in place of it, while the chat is here. */
  const keepAll = async (chat: string, records: readonly Sealed[], to: KeyValues) => {
    if (await keptChat(chat, to)) for (const record of records) await keep(chat, record, to);
  };

  /** How far the copy has the changes of a chat: read for it alone, or with those of all. */
  const cursors = async (chat?: string, from: KeyValues = copy) =>
    (await Promise.all([cursorAt(chat), cursorAt(ALL)].map((key) => from.getItem(key)))).filter(isCursor).map(Number);
  const readTo = async (chat?: string, from?: KeyValues) => Math.max(0, ...await cursors(chat, from));

  const changesAfter = (cursor: number, chat?: string) => `/v1/changes?after=${cursor}&${chat === ALL ? "" : chat ? `chat=${chat}` : "summaries=true"}`;

  const take = async (page: Changes, to: ManyValues) => {
    // At once what the following asks for one by one.
    const chats = new Set([...page.chats.map(({ id }) => id), ...page.records.map((record) => record.chat_id)]);
    for (const chat of chats) touched.add(chat);
    await to.getItems([...[...chats].flatMap((chat) => [chatAt(chat), WAITING + chat]), ...page.records.map((record) => recordAt(record.chat_id, record.id))]);
    const gone = new Set<string>();
    for (const changed of page.chats) {
      if (changed.deleted) await to.removeItem(WAITING + changed.id);
      if (changed.deleted) await forget(changed.id, to);
      else if (!await keepChat(changed, to)) gone.add(changed.id);
    }
    for (const { id, chat_id, revision, ciphertext, deleted } of page.records) {
      if (gone.has(chat_id) || (await waitingOf(to, chat_id))?.to === "remove") continue;
      if (deleted) await to.removeItem(recordAt(chat_id, id));
      else await keep(chat_id, { id, revision: revision!, ciphertext: ciphertext! }, to);
    }
  };
  /**
   * At the end of a read of `chat` or `ALL` the copy has every chat of it: records of one that it does
   * not have were deleted with it. One with a cursor of its own may still be read by another tab.
   */
  const tidy = async (chat: string, to: ManyValues) => {
    if (chat !== ALL) return await keptChat(chat, to) ? undefined : forget(chat, to);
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
    const turn = (key: string) => own.includes(key) ? 2 : key.startsWith(cursorAt()) ? 0 : 1;
    for (const key of (await from.keys()).sort((one, other) => turn(one) - turn(other))) {
      // Nobody will tell of what was deleted before.
      const waits = key.startsWith(NOTED) || key.startsWith(WAITING) && await waitingOf(from, key.slice(WAITING.length)).then((note) => note && !note.done, () => false);
      if (!waits) await from.removeItem(key);
    }
  };

  /** Brings the copy up to date: one chat, `ALL` of them, or what the list shows of them. */
  const pull = async (chat?: string) => {
    /** How far the copy was when this read, or its last page, began. */
    let from = await readTo(chat);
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
        if (instead) await empty(chat, now);
        for (const one of instead ?? [page]) await take(one, now);
        if (chat && !page.more) await tidy(chat, now);
        await now.setItem(cursorAt(chat), String(after));
        if (!page.more) await now.removeItem(firstAt(chat));
        else if (whole) await now.setItem(firstAt(chat), "1");
        if (!chat || chat === ALL) covered = !instead && covered !== undefined && from <= covered ? Math.max(covered, after) : undefined;
        return true;
      });
      if (instead) keys.clear();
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
  /** The copy will do when the service cannot be asked, if it was whole once. */
  const syncIfPossible = async (chat?: string) => {
    try {
      await sync(chat);
    } catch (error) {
      if (shutOut(error) || !await isWhole(copy, chat)) throw error;
    }
  };
  /**
   * Looks at the copy in one step, as it is after a read of `chat`, `ALL`, or the list.
   * Another read may have put a copy without them in its place meanwhile: then it reads again.
   */
  const look = async <T>(chat: string | undefined, at: (now: ManyValues) => Promise<T>): Promise<T> => {
    for (;;) {
      const seen = await step(async (now) => await isWhole(now, chat) ? { value: await at(now) } : undefined);
      if (seen) return seen.value;
      await sync(chat);
    }
  };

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
      await step(async (now) => { if (!await keptChat(chat, now)) await keepChat({ id: chat, ...fresh }, now); });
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
  /** A note, which may have a key of its own before it: wrapped with the account key, and after a change of that with the one before too. */
  const openNote = async (chat: string, noted: string): Promise<string> => {
    const [ciphertext, ...wraps] = noted.split(" ").reverse() as [string, ...string[]];
    if (!wraps.length) return (await open(chat, chat, { revision: NOTE, ciphertext })).data;
    return fromUtf8(await cipher.openRecord(await Promise.any(wraps.map((wrapped) => unwrapChatKey(account, chat, wrapped))), place(chat, chat, NOTE), fromBase64(ciphertext)));
  };
  /** All that the service has of a chat, whatever is in the copy. */
  const pagesOf = async (chat: string): Promise<Changes[]> => {
    const pages: Changes[] = [];
    do {
      const after = pages.at(-1)?.cursor ?? 0;
      pages.push(await ask<Changes>({ method: "GET", path: `${changesAfter(after, chat)}${after ? "&whole=true" : ""}`, once: after > 0 }));
    } while (pages.at(-1)!.more);
    return pages;
  };
  /** Chats whose copy was damaged and is read again. Once: what the service has may be no better. */
  const mended = new Map<string, Promise<void>>();
  const mend = (chat: string): Promise<void> => {
    const known = mended.get(chat);
    if (known) return known;
    const mending = (async () => {
      const before = new Map(await copy.entriesOf(recordAt(chat)));
      const pages = await pagesOf(chat);
      await step(async (now) => {
        const here = await keptChat(chat, now);
        if (!here) return;
        for (const { chats, records } of pages) {
          for (const { deleted, ...about } of chats) if (!deleted && (about.seq ?? 0) >= (here.seq ?? 0)) await keepChat(about, now);
          for (const { id, revision, ciphertext } of records) {
            const here = await now.getItem(recordAt(chat, id)) ?? undefined;
            // One that this device wrote meanwhile stays. What was there before the service was asked is no newer, whatever it says.
            if (ciphertext && (here === before.get(recordAt(chat, id)) || recordIn(here)!.revision <= revision!)) await now.setItem(recordAt(chat, id), `${revision} ${ciphertext}`);
          }
        }
      });
      keys.delete(chat);
    })();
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
    const binnedUntil = waiting?.to === "restore" ? undefined : timeOf(about.binned_until) ?? (waiting && waiting.at + BIN);
    return { ...head, binnedUntil, deleteAt: timeOf(about.delete_at) };
  };

  // --- Changes that the service does not have yet ---
  /** No record has the revision 0, so a note never passes for one. */
  const NOTE = 0;

  // --- Deletions ---
  /** What is written to a chat goes before its deletion. */
  const before = new Map<string, Promise<unknown>>();
  /** Notes it in place of what waited before, from which moment on it holds here, and has it done. */
  const note = async (chat: string, to: Waiting["to"], after?: Promise<unknown>, kind?: string): Promise<Waiting> => {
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
      const next: Waiting = { to, at: Date.now(), kind };
      if (to === "remove") await forget(chat, now);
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
  const deliver = (chat: string) => copy.alone(chat, async () => {
    const waiting = await waitingOf(copy, chat);
    // What is written to it goes first, and then it is looked at again.
    if (!waiting || waiting.done || before.has(chat)) return;
    try {
      const now = waiting.to === "remove" ? void await send({ method: "DELETE", path: `/v1/chats/${chat}` })
        : await ask<WireChat>({ method: waiting.to === "bin" ? "PUT" : "DELETE", path: `/v1/chats/${chat}/bin` });
      await step(async (values) => {
        const same = await stillWaits(chat, waiting, values);
        if (now) await keepChat(now, values);
        if (!same) return;
        // An answer from before may still show the chat, until the service has told of its end.
        if (now) await values.removeItem(WAITING + chat);
        else await values.setItem(WAITING + chat, JSON.stringify({ ...waiting, done: true }));
      });
    } catch (error) {
      if (!refusedWith(error, "notFound")) throw error;
      await step(async (values) => {
        await forget(chat, values);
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
  };

  /** What this tab last told of each chat. */
  let told: Map<string, string> | undefined;
  /** The chats that had a note then. Another tab may have made it, or taken it back. */
  let noted: readonly string[] = [];
  const stateOf = ({ about, record, waiting }: KeptHead) => JSON.stringify([about, record?.revision, waiting?.to]);
  /** The chats that may not be as this tab last told them, of `only` these if those are all that can have changed. */
  const lookForNews = async (now: ManyValues): Promise<{ found: KeptHead[]; only?: readonly string[] }> => {
    const cursor = await readTo(undefined, now);
    const notes = (await now.keysOf(WAITING)).map((key) => key.slice(WAITING.length));
    const only = told && covered === cursor ? [...new Set([...touched, ...noted, ...notes])] : undefined;
    // From here on they are told of, or all are looked at again.
    touched = new Set();
    noted = notes;
    covered = undefined;
    const found = await heads(now, only);
    covered = cursor;
    return { found, only };
  };
  /** What is not as this tab last told it, whoever changed it. */
  const news = async (): Promise<HeadChange[]> => {
    const { found, only } = await look(undefined, lookForNews);
    const before = told ?? new Map<string, string>();
    const here = new Map(found.map((one) => [one.chat, stateOf(one)]));
    const gone = (only ?? [...before.keys()]).filter((chat) => before.has(chat) && !here.has(chat));
    const changed = await Promise.all(found.filter((one) => before.get(one.chat) !== here.get(one.chat)).map(async (one) => ({ chat: one.chat, head: await headOf(one) })));
    told = only ? new Map([...before, ...here]) : here;
    for (const chat of gone) told.delete(chat);
    // One just made gets its first record in a moment.
    for (const { chat, head } of changed) if (!head) told.delete(chat);
    return [...changed.filter(({ head }) => head), ...gone.map((chat) => ({ chat, head: undefined }))];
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

  return {
    async heads(here) {
      if (!here) await syncIfPossible();
      const first = !told;
      const at = first ? (now: ManyValues) => lookForNews(now).then(({ found }) => found) : heads;
      const found = here ? await step(async (now) => await isWhole(now) ? at(now) : []) : await look(undefined, at);
      if (first && !told) told = new Map(found.map((one) => [one.chat, stateOf(one)]));
      // Somebody else asked at the same moment, and what is told from now on follows on theirs.
      else if (first) covered = undefined;
      const read = await Promise.all(found.map(headOf));
      const damaged = here ? [] : read.flatMap((head, at) => head && !head.data ? at : []);
      if (damaged.length <= MENDS) {
        await Promise.all(damaged.map(async (at) => {
          const { chat, about, record } = found[at]!;
          const { data } = await openKept(chat, chat, record!, about).catch(() => ({ data: "" }));
          read[at] = { ...read[at]!, data };
        }));
      }
      return read.filter((head) => head !== undefined);
    },
    async changes() {
      void deliverAll().catch(() => {});
      // Before the copy is looked at: another request may read the list meanwhile, and what that brought is told the next time.
      const since = asked;
      const here = await isWhole(copy) ? await news() : [];
      if (here.length) {
        heard ||= since;
        return { changes: here, heard: since };
      }
      if (!heard) {
        // The list was shown as this device had it. What is newer is not waited for.
        if (!asked) await sync();
        const changes = await news();
        heard = true;
        return { changes, heard };
      }
      // The answer only says that there is something. Other requests may have brought newer data meanwhile.
      const after = await readTo();
      await send({ method: "GET", path: `${changesAfter(after)}&wait=${WAIT}` }).catch((error) => {
        if (!refusedWith(error, "resync")) throw error;
      });
      await sync();
      return { changes: await news(), heard };
    },
    sync,
    idFor: async (name, chat) => idFrom(chat ? await keyFor(chat) : account, name),
    async stored(chat) {
      const pages = await pagesOf(chat);
      const about = pages.flatMap(({ chats }) => chats).findLast(({ id, deleted }) => id === chat && !deleted);
      const records = pages.flatMap(({ records }) => records).filter(({ ciphertext }) => ciphertext);
      return Promise.all(records.map(({ id, revision, ciphertext }) => open(chat, id, { revision: revision!, ciphertext: ciphertext! }, about)));
    },
    async storedBlob(chat, id) {
      const [key, sealed] = [await knownKey(chat), await fetchBlob(chat, id)];
      return key && sealed && fromUtf8(await cipher.openBlob(key, { vault, chat, blob: id }, sealed));
    },
    deliver: deliverAll,
    delivered: allDelivered,
    async records(chats, known = () => 0, here) {
      // Not with a request for each.
      const asked = chats.length === 1 ? chats[0] : ALL;
      if (!here) await syncIfPossible(asked);
      else if (!await isWhole(copy, asked)) return [];
      const found = await look(asked, async (now) => ({ abouts: await now.getItems(chats.map(chatAt)), records: await now.entriesOf(...chats.map((chat) => recordAt(chat))) }));
      const abouts = new Map(chats.map((chat, at) => { const about = found.abouts[at]; return [chat, about ? JSON.parse(about) : undefined]; }));
      return Promise.all(found.records.flatMap(([key, value]) => {
        const [, chat, id] = key.split("/") as [string, string, string];
        const record = recordIn(value)!;
        return !record.revision || record.revision > known(id) ? [(here ? open : openKept)(chat, id, record, abouts.get(chat))
          // As with a head: it must not keep the other chats from being read.
          .catch((): ChatRecord => ({ chat, id, revision: record.revision, data: "" }))] : [];
      }));
    },
    readTo,
    async record(chat, id) {
      await sync(chat);
      const record = await look(chat, (now) => kept(chat, id, now));
      return record && openKept(chat, id, record);
    },
    async write(record) {
      const { chat, id } = record;
      const sealed = await seal(await keyFor(chat), record);
      try {
        await send({ method: "PUT", path: `/v1/chats/${chat}/records/${id}`, body: sealed });
      } catch (error) {
        return refused(chat, error);
      }
      await step((now) => keepAll(chat, [{ id, ...sealed }], now));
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
          // Nobody knows what it says, so nothing takes its place.
          return false;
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
    async noted(only) {
      const found = await step(async (now) => {
        const here = new Set(await chatsIn(now));
        const all = (await now.entriesOf(NOTED + (only ?? ""))).map(([key, ciphertext]) => ({ chat: key.slice(NOTED.length), ciphertext }));
        // Deleted while this device was away.
        for (const { chat } of all) if (!here.has(chat) && chat !== vault) await now.removeItem(NOTED + chat);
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
    async writeFile(chat, id, data) {
      // It never makes the chat again that another device, or the user meanwhile, deleted.
      if (!await knownKey(chat)) throw new ChatError("notFound", "The chat is gone.");
      await storeBlob(chat, id, data);
    },
    async removeBlob(chat, id) {
      await send({ method: "DELETE", path: `/v1/chats/${chat}/blobs/${id}` });
      await copy.removeItem(blobAt(chat, id));
    },
    async erase(chat, { readTo, messages, images, compactions }) {
      const key = await keyFor(chat);
      const shells = await Promise.all(messages.map(async (message) => ({ id: message.id, ...await seal(key, message) })));
      try {
        await send({
          method: "POST", path: `/v1/chats/${chat}/erase`,
          body: { read_to: readTo, messages: shells, blobs: images, compactions },
        });
      } catch (error) {
        return refused(chat, error);
      }
      await step((now) => keepAll(chat, shells, now));
      for (const id of images) await copy.removeItem(blobAt(chat, id));
      for (const id of compactions) await copy.removeItem(recordAt(chat, id));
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
      for (let from = 0; from < dates.length; from += DATES) {
        const chats = dates.slice(from, from + DATES).map(({ chat, deleteAt }) => ({ id: chat, delete_at: dateOf(deleteAt) }));
        const now = await ask<{ chats: typeof chats }>({ method: "POST", path: "/v1/chats/delete-at", body: { chats } });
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
    remove: async (chat, after, kind) => void await note(chat, "remove", after, kind),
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
    async keepTurn({ chat_id: chat, new_chat, records, delete_at }) {
      await step(async (now) => {
        const about = await keptChat(chat, now) ?? new_chat;
        // Else another device deleted it meanwhile.
        if (about) await keepChat({ ...about, id: chat, ...(delete_at !== undefined && { delete_at }) }, now);
        await keepAll(chat, records, now);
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
      return Object.fromEntries(await Promise.all((await look(undefined, chatsIn)).map(async (chat) => [chat, await wrapChatKey(next, chat, (await knownKey(chat))!)])));
    },
  };
}
