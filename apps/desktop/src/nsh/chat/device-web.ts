// What a browser keeps on this device, all in IndexedDB: the account key and the
// key for drafts, which no script can read out, and what is sealed with them. Each
// account has a database of its own, so that signing out deletes it whole.
import { signal } from "nsh";
import { sealedStorage } from "./engine/sealed";
import { type ChatStorage, type ManyValues, NotKept, plainStorage, roomy, type SharedValues } from "./engine/storage";
import type { AccountKey } from "./service/keys";
import type { VaultDevice } from "./vault-store";

/** What belongs to no account: the sign-in, and the list of releases. */
const COMMON = "phala-chat-device";
const databaseOf = (account: string) => `${COMMON}/${account}`;

const done = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

/** Resolves once all that was written is kept: the browser may find only at the end that it has no room. */
const settled = (transaction: IDBTransaction) => new Promise<void>((resolve, reject) => {
  transaction.oncomplete = () => resolve();
  transaction.onabort = () => reject(transaction.error ?? new Error("Nothing was kept."));
});

const databases = new Map<string, Promise<IDBDatabase>>();
const watchers = new Set<(name: string) => void>();
/** Those that are only copies, by their place, with what the device had no room for. */
const copies = new Map<string, SharedValues>();

/** `full`: what is new does not stay on this device. `outdated`: a tab with a newer version changed what is kept here, and this one can go on only after a reload. */
export const deviceTrouble = signal<"full" | "outdated" | undefined>(undefined);

/** Rejects where the browser keeps nothing, as in some private windows. */
function database(name: string): Promise<IDBDatabase> {
  const open = databases.get(name);
  if (open) return open;
  const request = indexedDB.open(name, 1);
  request.onupgradeneeded = () => { for (const name of ["keys", "values"]) request.result.createObjectStore(name); };
  const opened = done(request).then((made) => {
    const gone = () => {
      databases.delete(name);
      for (const place of copies.keys()) if (place.startsWith(`${name}/`)) copies.delete(place);
      watchers.forEach((notice) => notice(name));
    };
    // Another tab deletes it, or changes its form, and waits until every tab has let it go.
    made.onversionchange = ({ newVersion }) => {
      made.close();
      if (newVersion === null) gone();
      else deviceTrouble.set("outdated");
    };
    // The browser took it away, as when the user deletes what a site has stored.
    made.onclose = gone;
    return made;
  });
  databases.set(name, opened);
  opened.catch((error) => {
    databases.delete(name);
    if (error?.name === "VersionError") deviceTrouble.set("outdated");
  });
  return opened;
}

const store = async (from: Promise<IDBDatabase>, name: "keys" | "values", mode: IDBTransactionMode) => (await from).transaction(name, mode).objectStore(name);

/** The values whose names begin with `prefix`, under the rest of their names. Once their database was deleted, they are gone and none can be written. */
function valuesOf(name: string, prefix: string): SharedValues {
  const opened = database(name);
  const values = (mode: IDBTransactionMode) => store(opened, "values", mode);
  const together: SharedValues["together"] = async (work) => {
    const inside = await values("readwrite");
    const { transaction } = inside;
    const kept = settled(transaction);
    const worked = work(valuesIn(async () => inside, prefix));
    // It may have ended by itself.
    worked.catch(() => { try { transaction.abort(); } catch {} });
    const [result] = await Promise.all([worked, kept]);
    return result;
  };
  return {
    ...valuesIn(values, prefix), together,
    setItem: (key, value) => together((now) => now.setItem(key, value)),
    alone: (chat, work, ifFree) => navigator.locks.request(`${name}/${prefix}${chat}`, { ifAvailable: Boolean(ifFree) }, async (lock) => { if (lock) await work(); }),
    // Shared locks belong to pages recovering a closed window, never to the window itself.
    holder: async (chat) => (await navigator.locks.query()).held?.find((lock) => lock.mode === "exclusive" && lock.name === `${name}/${prefix}${chat}`)?.clientId,
  };
}

function valuesIn(values: (mode: IDBTransactionMode) => Promise<IDBObjectStore>, prefix: string): ManyValues {
  const range = (start = "") => IDBKeyRange.bound(prefix + start, `${prefix}${start}\uffff`);
  const short = (keys: readonly IDBValidKey[]) => keys.map((key) => String(key).slice(prefix.length));
  return {
    getItem: async (key) => await done((await values("readonly")).get(prefix + key)) ?? null,
    setItem: async (key, value) => void await done((await values("readwrite")).put(value, prefix + key)),
    removeItem: async (key) => done((await values("readwrite")).delete(prefix + key)),
    keys: async () => short(await done((await values("readonly")).getAllKeys(range()))),
    async getItems(keys) {
      const from = await values("readonly");
      return Promise.all(keys.map(async (key) => await done<string | undefined>(from.get(prefix + key)) ?? null));
    },
    async keysOf(...prefixes) {
      const from = await values("readonly");
      return short((await Promise.all(prefixes.map((start) => done(from.getAllKeys(range(start)))))).flat());
    },
    async entriesOf(...prefixes) {
      const from = await values("readonly");
      return (await Promise.all(prefixes.map(async (start) => {
        const [keys, found] = await Promise.all([done(from.getAllKeys(range(start))), done<string[]>(from.getAll(range(start)))]);
        return short(keys).map((key, at): [string, string] => [key, found[at]!]);
      }))).flat();
    },
    async write(changes) {
      const to = await values("readwrite");
      await Promise.all(changes.map(([key, value]) => value === null ? done(to.delete(prefix + key)) : done(to.put(value, prefix + key))));
    },
  };
}

function copyOf(name: string, prefix: string, held?: string): SharedValues {
  const place = `${name}/${prefix}`;
  const copy = copies.get(place) ?? roomy(valuesOf(name, prefix), () => deviceTrouble.set("full"), held);
  copies.set(place, copy);
  return copy;
}

async function sealingKey(name: string, id: string): Promise<CryptoKey> {
  const made = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  // One transaction, so two tabs that start together end up with the same key.
  const keys = await store(database(name), "keys", "readwrite");
  const existing: CryptoKey | undefined = await done(keys.get(id));
  if (existing) return existing;
  await done(keys.put(made, id));
  return made;
}

/** Encrypted storage of this device that belongs to no account. */
export const openDevice = async (place: string): Promise<ChatStorage> => sealedStorage(plainStorage(valuesOf(COMMON, `${place}.`)), await sealingKey(COMMON, place));

/** What is known of the signed list of releases. */
export const releaseValues = copyOf(COMMON, "releases/");

const ACCOUNT_KEY = "account key";
const DRAFTS_KEY = "drafts key";

/** Older browsers do not list them. */
const ofAccounts = async () => (await indexedDB.databases?.() ?? []).flatMap(({ name }) => name?.startsWith(databaseOf("")) ? name : []);

async function remove(name: string) {
  const own = await databases.get(name)?.catch(() => undefined);
  own?.close();
  databases.delete(name);
  const request = indexedDB.deleteDatabase(name);
  await Promise.race([done(request), new Promise((_, reject) => { request.onblocked = () => reject(new Error("Another tab does not let the chats go.")); })]);
}

export const vaultDevice: VaultDevice = {
  readKey: async (account) => done<AccountKey | undefined>((await store(database(databaseOf(account)), "keys", "readonly")).get(ACCOUNT_KEY)),
  async writeKey(account, key, _raw, instead) {
    // One transaction, so that no other tab writes between the look and the writing.
    const keys = await store(database(databaseOf(account)), "keys", "readwrite");
    const kept: AccountKey | undefined = await done(keys.get(ACCOUNT_KEY));
    if (kept && kept.vault !== key.vault && kept.vault !== instead) return false;
    const written = settled(keys.transaction);
    await Promise.all([done(keys.put(key, ACCOUNT_KEY)), written]).catch((error) => { throw new NotKept(error); });
    return true;
  },
  removeKey: async (account) => done((await store(database(databaseOf(account)), "keys", "readwrite")).delete(ACCOUNT_KEY)),
  openCopy: (account, vault) => copyOf(databaseOf(account), `copy/${vault}/`, "cursor/"),
  openDrafts: async (account, vault) => {
    const prefix = `drafts/${vault}/`;
    const values = valuesOf(databaseOf(account), prefix);
    // A suspended tab waiting for a close must not block the reloading tab. Only contenders that
    // actually wake up take turns reading and claiming the records, under a second, exclusive lock.
    const recover: SharedValues["alone"] = (key, work, ifFree) =>
      navigator.locks.request(`${databaseOf(account)}/${prefix}${key}`, { mode: "shared", ifAvailable: Boolean(ifFree) }, async (lock) => {
        if (lock) await values.alone(`recover/${key}`, work, ifFree);
      });
    return { ...sealedStorage(plainStorage(values), await sealingKey(databaseOf(account), DRAFTS_KEY)), alone: values.alone, holder: values.holder, recover };
  },
  tabsOf(account, vault) {
    const name = `${databaseOf(account)}/drafts/${vault}`;
    const channel = new BroadcastChannel(name);
    return {
      remember(id, keep) {
        try {
          // A single id, as written by earlier versions, is a list of one.
          const previous = sessionStorage.getItem(name)?.split(" ") ?? [];
          if (!keep || previous[0] === id) sessionStorage.setItem(name, [id, ...keep ?? previous].join(" "));
          return previous;
        } catch { return []; }
      },
      tell: (messages) => channel.postMessage(messages),
      hear: (notice, until) => {
        channel.onmessage = ({ data }: MessageEvent<readonly string[]>) => notice(data);
        until.addEventListener("abort", () => channel.close(), { once: true });
      },
    };
  },
  async otherAccounts(account) {
    const others = (await ofAccounts()).filter((name) => name !== databaseOf(account));
    return (await Promise.all(others.map(async (name) => done((await store(database(name), "keys", "readonly")).count())))).filter(Boolean).length;
  },
  async forget(account, everyone) {
    // One that cannot go does not keep the others.
    await Promise.all([remove(databaseOf(account)), everyone && ofAccounts().then((names) => Promise.all(names.filter((name) => name !== databaseOf(account)).map(remove)))]);
  },
  onForgotten(notice) {
    const watch = (name: string) => { if (name !== COMMON) notice(name.slice(databaseOf("").length)); };
    watchers.add(watch);
    return () => void watchers.delete(watch);
  },
};
