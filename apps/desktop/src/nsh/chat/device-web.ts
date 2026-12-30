// What a browser keeps of a chat on this device: sealed with a key that no
// script can read out, both in IndexedDB.
import { sealedStorage } from "./engine/sealed";
import { type ChatStorage, type KeyValues, plainStorage } from "./engine/storage";

const NAME = "phala-chat-device";

const done = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

async function database(): Promise<IDBDatabase> {
  const request = indexedDB.open(NAME, 1);
  request.onupgradeneeded = () => { for (const name of ["keys", "values"]) request.result.createObjectStore(name); };
  return done(request);
}

async function deviceKey(db: IDBDatabase, account: string): Promise<CryptoKey> {
  const made = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  // One transaction, so two tabs that start together end up with the same key.
  const keys = db.transaction("keys", "readwrite").objectStore("keys");
  const existing: CryptoKey | undefined = await done(keys.get(account));
  if (existing) return existing;
  await done(keys.put(made, account));
  return made;
}

/** Rejects where the browser keeps nothing, as in some private windows. */
export async function openDevice(account: string): Promise<ChatStorage> {
  const db = await database();
  const store = (mode: IDBTransactionMode) => db.transaction("values", mode).objectStore("values");
  const values: KeyValues = {
    getItem: async (key) => await done(store("readonly").get(key)) ?? null,
    setItem: async (key, value) => void await done(store("readwrite").put(value, key)),
    removeItem: async (key) => done(store("readwrite").delete(key)),
    keys: async () => (await done(store("readonly").getAllKeys())).map(String),
  };
  return sealedStorage(plainStorage(values, `${account}.`), await deviceKey(db, account));
}
