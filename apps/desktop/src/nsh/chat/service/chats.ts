// The chats of one vault. The service holds them, and this device keeps a copy
// of the same ciphertext to read without a connection.
import { type ChatHead, type ChatRecord, type ChatStorage, type DeleteDate, type KeyValues, RevisionConflict, type SharedValues } from "../engine/storage";
import type { TurnStore } from "../engine/types";
import { type Bytes, fromBase64, fromUtf8, readAll, randomBytes, toBase64, utf8 } from "./bytes";
import type { RecordCipher } from "./channel";
import { type AccountKey, unwrapChatKey, wrapChatKey } from "./keys";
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

/** In place of a chat's id, all chats with all their records. */
const ALL = "all";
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
  // Its keys have letters, digits, `-` and `/` alone: apps keep it as files.
  const cursorAt = (chat = "") => `cursor/${chat}`;
  const chatAt = (chat: string) => `chat/${chat}`;
  const recordAt = (chat: string, id = "") => `record/${chat}/${id}`;
  const blobAt = (chat: string, id = "") => `blob/${chat}/${id}`;
  const starting = async (values: KeyValues, ...prefixes: string[]) => (await values.keys()).filter((key) => prefixes.some((prefix) => key.startsWith(prefix)));
  const forget = async (chat: string, from: KeyValues = copy) => {
    keys.delete(chat);
    for (const key of [cursorAt(chat), chatAt(chat), ...await starting(from, recordAt(chat), blobAt(chat))]) await from.removeItem(key);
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
    await to.setItem(chatAt(id), JSON.stringify({ seq, wrapped_key, key_version, binned_until, delete_at }));
    return true;
  };
  const chatsIn = async (values: KeyValues) => (await starting(values, chatAt(""))).map((key) => key.slice(chatAt("").length));
  const kept = async (chat: string, id: string, from: KeyValues = copy) => {
    const value = await from.getItem(recordAt(chat, id));
    if (value === null) return undefined;
    const space = value.indexOf(" ");
    return { revision: Number(value.slice(0, space)), ciphertext: value.slice(space + 1) };
  };
  /** A page of changes may be older than what this device wrote meanwhile. */
  const keep = async (chat: string, { id, revision, ciphertext }: Sealed, to: KeyValues) => {
    if (((await kept(chat, id, to))?.revision ?? 0) < revision) await to.setItem(recordAt(chat, id), `${revision} ${ciphertext}`);
  };
  /** Keeps what this device wrote, or was told in place of it, while the chat is here. */
  const keepAll = async (chat: string, records: readonly Sealed[], to: KeyValues) => {
    if (await keptChat(chat, to)) for (const record of records) await keep(chat, record, to);
  };

  /** How far the copy has the changes of a chat: read for it alone, or with those of all. */
  const cursors = async (chat?: string, from: KeyValues = copy) =>
    (await Promise.all([cursorAt(chat), cursorAt(ALL)].map((key) => from.getItem(key)))).filter((cursor) => cursor !== null).map(Number);
  const readTo = async (chat?: string, from?: KeyValues) => Math.max(0, ...await cursors(chat, from));

  /** Chats whose heads changed in the copy, until `changes` tells of them. */
  let news = new Set<string>();
  const changesAfter = (cursor: number, chat?: string) => `/v1/changes?after=${cursor}&${chat === ALL ? "" : chat ? `chat=${chat}` : "summaries=true"}`;

  const take = async (page: Changes, to: KeyValues) => {
    const gone = new Set<string>();
    for (const changed of page.chats) {
      if (changed.deleted) await forget(changed.id, to);
      else if (!await keepChat(changed, to)) gone.add(changed.id);
    }
    for (const { id, chat_id, revision, ciphertext, deleted } of page.records) {
      if (gone.has(chat_id)) continue;
      if (deleted) await to.removeItem(recordAt(chat_id, id));
      else await keep(chat_id, { id, revision: revision!, ciphertext: ciphertext! }, to);
    }
  };
  /**
   * Empties the copy, which holds nothing that the service does not have. The cursors of
   * `chat` go last: where an app that ends meanwhile keeps the half of it, they are still
   * too old, and all is read again.
   */
  const empty = async (chat: string | undefined, from: KeyValues) => {
    const own = [cursorAt(chat), cursorAt(ALL)];
    const turn = (key: string) => own.includes(key) ? 2 : key.startsWith(cursorAt()) ? 0 : 1;
    for (const key of (await from.keys()).sort((one, other) => turn(one) - turn(other))) await from.removeItem(key);
  };

  /** Brings the copy up to date: one chat, `ALL` of them, or what the list shows of them. */
  const pull = async (chat?: string) => {
    /** How far the copy was when this read, or its last page, began. */
    let from = await readTo(chat);
    let after = from;
    /**
     * This read began at 0, so what was deleted before does not matter to it. Only while
     * its pages follow each other: after a lost answer the database may be another state
     * of itself, and the next read starts from the kept cursor without this.
     */
    let whole = !after;
    /** All pages of a read that takes the place of a copy that is too old. */
    let instead: Changes[] | undefined;
    for (;;) {
      let page: Changes;
      try {
        page = await ask<Changes>({ method: "GET", path: `${changesAfter(after, chat)}${whole && after ? "&whole=true" : ""}`, once: whole && after > 0 });
      } catch (error) {
        if (!after || !refusedWith(error, "resync")) throw error;
        // What was deleted meanwhile is not told any more.
        for (const id of await chatsIn(copy)) news.add(id);
        after = 0;
        whole = true;
        instead = [];
        continue;
      }
      for (const id of [...page.chats.map((changed) => changed.id), ...page.records.map((record) => record.chat_id)]) news.add(id);
      after = page.cursor;
      instead?.push(page);
      if (instead && page.more) continue;
      // The pages and how far they go are kept as one, and only on top of what they were asked for.
      const taken = await copy.together(async (now) => {
        if (await readTo(chat, now) !== from) return false;
        if (instead) await empty(chat, now);
        for (const one of instead ?? [page]) await take(one, now);
        await now.setItem(cursorAt(chat), String(after));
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
  /** One after another, as each writes the copy. */
  let pulls = Promise.resolve();
  const sync = (chat?: string) => {
    const pulled = pulls.then(() => pull(chat));
    pulls = pulled.catch(() => {});
    return pulled;
  };
  /** The copy will do when the service cannot be asked. */
  const syncIfPossible = async (chat?: string) => {
    try {
      await sync(chat);
    } catch (error) {
      if (shutOut(error) || !(await cursors(chat)).length) throw error;
    }
  };
  /**
   * Looks at the copy in one step, as it is after a read of `chat`, `ALL`, or the list.
   * Another read may have put a copy without them in its place meanwhile: then it reads again.
   */
  const look = async <T>(chat: string | undefined, at: (now: KeyValues) => Promise<T>): Promise<T> => {
    for (;;) {
      const seen = await copy.together(async (now) => (await cursors(chat, now)).length ? { value: await at(now) } : undefined);
      if (seen) return seen.value;
      await sync(chat);
    }
  };

  // --- Keys ---
  const keys = new Map<string, Promise<Bytes>>();
  /** Keys of chats that the service does not know yet, or did not confirm. */
  const made = new Map<string, WrappedKey>();
  const knownKey = async (chat: string): Promise<Bytes | undefined> => {
    let key = keys.get(chat);
    if (!key) {
      const wrapped = (await keptChat(chat))?.wrapped_key ?? made.get(chat)?.wrapped_key;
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
      await copy.together(async (now) => { if (!await keptChat(chat, now)) await keepChat({ id: chat, ...fresh }, now); });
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
  const open = async (chat: string, id: string, { revision, ciphertext }: { revision: number; ciphertext: string }): Promise<ChatRecord> => {
    // Again after a failure: the wrap for a new account key may have come while the old one was tried.
    const key = await knownKey(chat).catch(() => knownKey(chat));
    if (!key) throw new Error("The chat has no key.");
    return { chat, id, revision, data: fromUtf8(await cipher.openRecord(key, place(chat, id, revision), fromBase64(ciphertext))) };
  };
  const seal = async (key: Bytes, { chat, id, revision, data }: ChatRecord) =>
    ({ revision, ciphertext: toBase64(await cipher.sealRecord(key, place(chat, id, revision), utf8(data))) });
  /** Throws `RevisionConflict` for a refusal that says what is stored. */
  const refused = async (chat: string, error: unknown): Promise<never> => {
    const current: WireRecord | undefined = refusedWith(error, "conflict") ? error.answer.current : undefined;
    if (!current?.ciphertext) throw error;
    const stored = { id: current.id, revision: current.revision!, ciphertext: current.ciphertext };
    await copy.together((now) => keepAll(chat, [stored], now));
    throw new RevisionConflict(await open(chat, stored.id, stored));
  };

  const keptHead = async (chat: string, now: KeyValues) => ({ chat, about: await keptChat(chat, now), record: await kept(chat, chat, now) });
  const headOf = async ({ chat, about, record }: Awaited<ReturnType<typeof keptHead>>): Promise<ChatHead | undefined> => {
    if (!about || !record) return undefined;
    // One that does not open is counted as unreadable by whoever reads its data.
    const head = await open(chat, chat, record).catch((): ChatRecord => ({ chat, id: chat, revision: record.revision, data: "" }));
    return { ...head, binnedUntil: timeOf(about.binned_until), deleteAt: timeOf(about.delete_at) };
  };

  return {
    async heads() {
      await syncIfPossible();
      const found = await look(undefined, async (now) => Promise.all((await chatsIn(now)).map((chat) => keptHead(chat, now))));
      const heads = await Promise.all(found.map(headOf));
      return heads.filter((head) => head !== undefined);
    },
    async changes() {
      if (!news.size) {
        // The answer only says that there is something. Other requests may have brought newer data meanwhile.
        const after = await readTo();
        await send({ method: "GET", path: `${changesAfter(after)}&wait=${WAIT}` }).catch((error) => {
          if (!refusedWith(error, "resync")) throw error;
        });
        await sync();
      }
      const changed = [...news];
      news = new Set();
      const found = await look(undefined, (now) => Promise.all(changed.map((chat) => keptHead(chat, now)))).catch((error) => {
        for (const chat of changed) news.add(chat);
        throw error;
      });
      const heads = await Promise.all(found.map(async (one) => {
        const head = await headOf(one);
        // One just made gets its first record in a moment.
        return head || !one.about ? [{ chat: one.chat, head }] : [];
      }));
      return heads.flat();
    },
    async records(chats, known = () => 0) {
      // Not with a request for each.
      const asked = chats.length === 1 ? chats[0] : ALL;
      await syncIfPossible(asked);
      const wanted = new Set(chats);
      const found = await look(asked, async (now) => Promise.all((await starting(now, "record/")).map(async (key) => {
        const [, chat, id] = key.split("/") as [string, string, string];
        return { chat, id, record: wanted.has(chat) ? await kept(chat, id, now) : undefined };
      })));
      return Promise.all(found.flatMap(({ chat, id, record }) => record && record.revision > known(id) ? [open(chat, id, record)] : []));
    },
    readTo,
    async record(chat, id) {
      await sync(chat);
      const record = await look(chat, (now) => kept(chat, id, now));
      return record && open(chat, id, record);
    },
    async write(record) {
      const { chat, id } = record;
      const sealed = await seal(await keyFor(chat), record);
      try {
        await send({ method: "PUT", path: `/v1/chats/${chat}/records/${id}`, body: sealed });
      } catch (error) {
        return refused(chat, error);
      }
      await copy.together((now) => keepAll(chat, [{ id, ...sealed }], now));
    },
    async readBlob(chat, id) {
      const key = await knownKey(chat);
      if (!key) return undefined;
      const here = await copy.getItem(blobAt(chat, id));
      let sealed: Bytes;
      if (here !== null) sealed = fromBase64(here);
      else {
        try {
          sealed = await readAll((await service.open({ method: "GET", path: `/v1/chats/${chat}/blobs/${id}`, binary: true })).body);
        } catch (error) {
          if (refusedWith(error, "notFound")) return undefined;
          throw error;
        }
        await copy.setItem(blobAt(chat, id), toBase64(sealed));
      }
      return fromUtf8(await cipher.openBlob(key, { vault, chat, blob: id }, sealed));
    },
    async writeBlob(chat, id, data) {
      const sealed = await cipher.sealBlob(await keyFor(chat), { vault, chat, blob: id }, utf8(data));
      try {
        await send({ method: "PUT", path: `/v1/chats/${chat}/blobs/${id}`, body: sealed });
      } catch (error) {
        // An earlier try arrived. Its nonce was another one, so this copy is not what is stored.
        if (refusedWith(error, "conflict")) return;
        throw error;
      }
      await copy.setItem(blobAt(chat, id), toBase64(sealed));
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
      await copy.together((now) => keepAll(chat, shells, now));
      for (const id of images) await copy.removeItem(blobAt(chat, id));
      for (const id of compactions) await copy.removeItem(recordAt(chat, id));
    },
    async bin(chat) {
      const binned = await ask<WireChat>({ method: "PUT", path: `/v1/chats/${chat}/bin` });
      await copy.together((now) => keepChat(binned, now));
      return Date.parse(binned.binned_until!);
    },
    async restore(chat) {
      const restored = await ask<WireChat>({ method: "DELETE", path: `/v1/chats/${chat}/bin` });
      await copy.together((now) => keepChat(restored, now));
    },
    async setDeleteDates(dates) {
      const set: DeleteDate[] = [];
      for (let from = 0; from < dates.length; from += DATES) {
        const chats = dates.slice(from, from + DATES).map(({ chat, deleteAt }) => ({ id: chat, delete_at: dateOf(deleteAt) }));
        const now = await ask<{ chats: typeof chats }>({ method: "POST", path: "/v1/chats/delete-at", body: { chats } });
        for (const { id, delete_at } of now.chats) {
          await copy.together(async (now) => {
            const about = await keptChat(id, now);
            if (about) await keepChat({ ...about, id, delete_at }, now);
          });
          set.push({ chat: id, deleteAt: timeOf(delete_at) ?? null });
        }
      }
      return set;
    },
    async remove(chat) {
      await send({ method: "DELETE", path: `/v1/chats/${chat}` });
      await forget(chat);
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
      await copy.together(async (now) => {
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
      await sync();
      return Object.fromEntries(await Promise.all((await look(undefined, chatsIn)).map(async (chat) => [chat, await wrapChatKey(next, chat, (await knownKey(chat))!)])));
    },
  };
}
