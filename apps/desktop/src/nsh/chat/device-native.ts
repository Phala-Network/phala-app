// What the desktop and phone apps keep of a chat on this device. Rust seals each value in a
// file of its own, with a key that only the system's key store holds and that
// never comes here: `ext/chat-host/src/sealed_values.rs`.
import type { NativeFolders } from "./engine/folder-read";
import { KeyLost } from "./engine/sealed";
import { type ChatStorage, inTurns, type KeyValues, plainStorage, unshared } from "./engine/storage";
import { fromBase64, toBase64 } from "./service/bytes";
import { type AccountKey, holdKey } from "./service/keys";
import { type ChatHostModule, nativeCopy } from "./service/platform-native";
import type { VaultDevice } from "./vault-store";

/** What a module that seals values does, with the states as names. */
export interface SealedValues {
  /** Reads all of an account. `ready` alone lets anything be written; the other states are reasons why not. */
  open: (account: string) => Promise<{ state: string; items?: readonly (readonly [string, string])[] }>;
  set: (account: string, key: string, data: string) => Promise<unknown>;
  remove: (account: string, key: string) => Promise<unknown>;
  /** Deletes all of an account, its key too. */
  clear: (account: string) => Promise<unknown>;
}

/** `ChatValues` of the module `chat-host`. */
type NativeValues = Omit<SealedValues, "open"> & { open: (account: string) => Promise<string> };

export const deviceValues = ({ open, set, remove, clear }: NativeValues): SealedValues => ({ open: async (account) => JSON.parse(await open(account)), set, remove, clear });

/**
 * Rejects where the system keeps no key, or does not give it now. `prefix` begins the names of what is used of the place.
 * All that open one place share it with its locks, so who opens it again waits for the last writes of the one before.
 */
export const openNativeDevice = (files: SealedValues, shared = new Map<string, ChatStorage>()) => async function open(account: string, prefix = ""): Promise<ChatStorage> {
  // Apart from any other use of these files, with a key of its own.
  const place = draftsOf(account);
  const { state, items } = await files.open(place);
  if (state === "keyMissing") {
    throw new KeyLost(async () => {
      await files.clear(place);
      shared.clear();
      return open(account, prefix);
    });
  }
  if (state !== "ready" || !items) throw new Error(`This device keeps no drafts: ${state}.`);
  const there = shared.get(place + prefix);
  if (there) return there;
  const known = new Map(items.flatMap(([key, value]) => key.startsWith(prefix) ? [[key.slice(prefix.length), value]] : []));
  const values: KeyValues = {
    getItem: async (key) => known.get(key) ?? null,
    setItem: async (key, value) => {
      await files.set(place, prefix + key, value);
      known.set(key, value);
    },
    removeItem: async (key) => {
      await files.remove(place, prefix + key);
      known.delete(key);
    },
    keys: async () => [...known.keys()],
  };
  const storage = { ...plainStorage(values), alone: inTurns() };
  shared.set(place + prefix, storage);
  return storage;
};

const KEY = "account key";
const draftsOf = (account: string) => `drafts.${account}`;

/** The account key, sealed like the drafts, and the copies. Without a key store the key stays only while the app runs. */
export function nativeVaultDevice(files: SealedValues, host: ChatHostModule, folders?: NativeFolders): VaultDevice {
  const held = new Map<string, AccountKey>();
  const shared = new Map<string, ChatStorage>();
  const placeOf = (account: string) => `vault.${account}`;
  /** What is being written since the last sign-out: keys, and the copies opened since. */
  let open = { writes: new Set<Promise<void>>(), over: false };
  const tracked = <T>({ writes }: typeof open, write: Promise<T>): Promise<T> => {
    const settled = write.then(() => {}, () => {});
    writes.add(settled);
    void settled.then(() => writes.delete(settled));
    return write;
  };
  const keep = async (account: string, key: AccountKey, raw: Uint8Array) => {
    const place = placeOf(account);
    let { state } = await files.open(place);
    if (state === "keyMissing") {
      await files.clear(place);
      ({ state } = await files.open(place));
    }
    if (state === "ready") await files.set(place, KEY, JSON.stringify({ vault: key.vault, version: key.version, raw: toBase64(raw) }));
  };
  return {
    clearsAllCopies: true,
    async readKey(account) {
      const { state, items } = await files.open(placeOf(account));
      if (state === "locked") throw new Error("This device does not give its keys now.");
      const kept = items?.find(([key]) => key === KEY)?.[1];
      if (!kept) return held.get(account);
      const { raw, ...place } = JSON.parse(kept);
      return holdKey(fromBase64(raw), place);
    },
    async writeKey(account, key, raw) {
      held.set(account, key);
      await tracked(open, keep(account, key, raw));
      // The app has one window with chats, so nobody else writes.
      return true;
    },
    async removeKey(account) {
      held.delete(account);
      await files.clear(placeOf(account));
    },
    openCopy(_account, vault) {
      const copy = nativeCopy(host, vault);
      const own = open;
      return unshared({
        ...copy,
        async setItem(key, value) {
          if (own.over) throw new Error("The account was signed out.");
          await tracked(own, copy.setItem(key, value));
        },
        async write(changes) {
          if (own.over) throw new Error("The account was signed out.");
          await tracked(own, copy.write(changes));
        },
      });
    },
    openDrafts: (account, vault) => openNativeDevice(files, shared)(account, `${vault}.`),
    async forget(account) {
      held.delete(account);
      open.over = true;
      const { writes } = open;
      open = { writes: new Set(), over: false };
      // What is written after the deletion would stay.
      const cleared = folders?.control(account, JSON.stringify({ action: "clear" })).then(() => true, () => false);
      await Promise.all(writes);
      await files.clear(placeOf(account));
      await files.clear(draftsOf(account));
      shared.clear();
      // Of every account. The others keep their keys, and read their chats from the service again.
      await host.ChatCopies.clear();
      if (cleared && !await cleared) throw new Error("Could not clear folder permissions.");
    },
  };
}
