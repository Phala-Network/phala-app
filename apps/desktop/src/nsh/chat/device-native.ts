// What the desktop app keeps of a chat on this device. Rust seals each value in a
// file of its own, with a key that only the system's key store holds and that
// never comes here: `ext/pap-host/src/sealed_values.rs`.
import { KeyLost } from "./engine/sealed";
import { type ChatStorage, type KeyValues, plainStorage } from "./engine/storage";

/** The commands of the desktop's host. */
export interface SealedValues {
  /** Reads all of an account. `ready` alone lets anything be written; the other states are reasons why not. */
  open: (account: string) => Promise<{ state: string; items?: readonly (readonly [string, string])[] }>;
  set: (account: string, key: string, data: string) => Promise<unknown>;
  remove: (account: string, key: string) => Promise<unknown>;
  /** Deletes all of an account, its key too. */
  clear: (account: string) => Promise<unknown>;
}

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
