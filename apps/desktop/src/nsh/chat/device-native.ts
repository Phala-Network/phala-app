// What the desktop and phone apps keep of a chat on this device. Rust seals each value in a
// file of its own, with a key that only the system's key store holds and that
// never comes here: `ext/chat-host/src/sealed_values.rs`.
import { KeyLost } from "./engine/sealed";
import { type ChatStorage, type KeyValues, plainStorage } from "./engine/storage";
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

/** Rejects where the system keeps no key, or does not give it now. */
export const openNativeDevice = (files: SealedValues) => async function open(account: string): Promise<ChatStorage> {
  // Apart from any other use of these files, with a key of its own.
  const place = `drafts.${account}`;
  const { state, items } = await files.open(place);
  if (state === "keyMissing") {
    throw new KeyLost(async () => {
      await files.clear(place);
      return open(account);
    });
  }
  if (state !== "ready" || !items) throw new Error(`This device keeps no drafts: ${state}.`);
  const known = new Map(items);
  const values: KeyValues = {
    getItem: async (key) => known.get(key) ?? null,
    setItem: async (key, value) => {
      await files.set(place, key, value);
      known.set(key, value);
    },
    removeItem: async (key) => {
      await files.remove(place, key);
      known.delete(key);
    },
    keys: async () => [...known.keys()],
  };
  return plainStorage(values);
};

const KEY = "account key";

/** The account key, sealed like the drafts. Without a key store it stays only while the app runs. */
export function nativeVaultDevice(files: SealedValues, host: ChatHostModule): VaultDevice {
  const held = new Map<string, AccountKey>();
  const placeOf = (account: string) => `vault.${account}`;
  return {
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
      const place = placeOf(account);
      let { state } = await files.open(place);
      if (state === "keyMissing") {
        await files.clear(place);
        ({ state } = await files.open(place));
      }
      if (state === "ready") await files.set(place, KEY, JSON.stringify({ vault: key.vault, version: key.version, raw: toBase64(raw) }));
    },
    async removeKey(account) {
      held.delete(account);
      await files.clear(placeOf(account));
    },
    openCopy: (vault) => nativeCopy(host, vault),
  };
}
