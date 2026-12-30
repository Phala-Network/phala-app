// What a browser keeps on this device, all in IndexedDB: the account key and the
// key for drafts, which no script can read out, and what is sealed with them.
import { sealedStorage } from "./engine/sealed";
import { type ChatStorage, type KeyValues, plainStorage } from "./engine/storage";
import type { AccountKey } from "./service/keys";
import type { VaultDevice } from "./vault-store";

const NAME = "phala-chat-device";

const done = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

let opened: Promise<IDBDatabase> | undefined;
/** Rejects where the browser keeps nothing, as in some private windows. */
const database = () => opened ??= (() => {
  const request = indexedDB.open(NAME, 1);
  request.onupgradeneeded = () => { for (const name of ["keys", "values"]) request.result.createObjectStore(name); };
  return done(request);
})();

const store = async (name: "keys" | "values", mode: IDBTransactionMode) => (await database()).transaction(name, mode).objectStore(name);

/** The values whose names begin with `prefix`, under the rest of their names. */
const valuesOf = (prefix: string): KeyValues => ({
  getItem: async (key) => await done((await store("values", "readonly")).get(prefix + key)) ?? null,
  setItem: async (key, value) => void await done((await store("values", "readwrite")).put(value, prefix + key)),
  removeItem: async (key) => done((await store("values", "readwrite")).delete(prefix + key)),
  keys: async () => (await done((await store("values", "readonly")).getAllKeys(IDBKeyRange.bound(prefix, `${prefix}\uffff`)))).map((key) => String(key).slice(prefix.length)),
});

async function draftsKey(account: string): Promise<CryptoKey> {
  const made = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  // One transaction, so two tabs that start together end up with the same key.
  const keys = await store("keys", "readwrite");
  const existing: CryptoKey | undefined = await done(keys.get(account));
  if (existing) return existing;
  await done(keys.put(made, account));
  return made;
}

/** Drafts and what else the service does not get. */
export const openDevice = async (account: string): Promise<ChatStorage> => sealedStorage(plainStorage(valuesOf(`${account}.`)), await draftsKey(account));

/** What is known of the signed list of releases. */
export const releaseValues = valuesOf("releases/");

const accountKeyAt = (account: string) => `account key/${account}`;

export const vaultDevice: VaultDevice = {
  readKey: async (account) => done<AccountKey | undefined>((await store("keys", "readonly")).get(accountKeyAt(account))),
  writeKey: async (account, key) => void await done((await store("keys", "readwrite")).put(key, accountKeyAt(account))),
  removeKey: async (account) => done((await store("keys", "readwrite")).delete(accountKeyAt(account))),
  openCopy: (vault) => valuesOf(`copy/${vault}/`),
};
