// Encryption for what stays on this device. Chats at the service have their own
// format, which services/chat/SPEC.md describes.
import { fromBase64, toBase64, utf8 } from "../service/bytes";
import { type ChatStorage, RevisionConflict } from "./storage";

const NONCE = 12;

/** There are values, and the key store says that it has no key for them. */
export class KeyLost extends Error {
  /** Deletes those values, and opens the storage with a new key. */
  readonly startOver: () => Promise<ChatStorage>;

  constructor(startOver: () => Promise<ChatStorage>) {
    super("The key of this device's storage is gone.");
    this.startOver = startOver;
  }
}

/**
 * Seals data and images with AES-256-GCM. Each is bound to its place, and a
 * record to its revision too, so none can stand in for another.
 */
export function sealedStorage(storage: ChatStorage, key: CryptoKey): ChatStorage {
  const algorithm = (nonce: Uint8Array<ArrayBuffer>, place: readonly (string | number)[]) =>
    ({ name: "AES-GCM", iv: nonce, additionalData: utf8(JSON.stringify(place)) });
  const seal = async (text: string, ...place: (string | number)[]) => {
    const nonce = crypto.getRandomValues(new Uint8Array(NONCE));
    const sealed = new Uint8Array(await crypto.subtle.encrypt(algorithm(nonce, place), key, utf8(text)));
    const whole = new Uint8Array(NONCE + sealed.length);
    whole.set(nonce);
    whole.set(sealed, NONCE);
    return toBase64(whole);
  };
  const open = async (data: string, ...place: (string | number)[]) => {
    const whole = fromBase64(data);
    return new TextDecoder().decode(await crypto.subtle.decrypt(algorithm(whole.slice(0, NONCE), place), key, whole.slice(NONCE)));
  };
  return {
    heads: async () => openAll([...await storage.heads()]),
    records: async (chats) => openAll([...await storage.records(chats)]),
    readTo: storage.readTo,
    idFor: storage.idFor, slots: storage.slots, reserve: storage.reserve,
    async record(chat, id) {
      const record = await storage.record(chat, id);
      return record && { ...record, data: await open(record.data, "record", chat, id, record.revision) };
    },
    write: async (record) => storage.write({ ...record, data: await seal(record.data, "record", record.chat, record.id, record.revision) }),
    async readBlob(chat, id) {
      const data = await storage.readBlob(chat, id);
      return data && open(data, "blob", chat, id);
    },
    writeBlob: async (chat, id, data) => storage.writeBlob(chat, id, await seal(data, "blob", chat, id)),
    removeBlob: storage.removeBlob,
    erase: async (chat, erased) => storage.erase(chat, {
      ...erased, messages: await Promise.all(erased.messages.map(async (record) => ({ ...record, data: await seal(record.data, "record", chat, record.id, record.revision) }))),
    }),
    bin: storage.bin,
    restore: storage.restore,
    setDeleteDates: storage.setDeleteDates,
    async remove(shown, ...more) {
      if (shown.data === undefined) return storage.remove(shown, ...more);
      // Sealed anew, the same words have other data. So it is opened first, and then no other may be there.
      const now = await storage.record(shown.chat, shown.chat);
      if (now && await open(now.data, "record", now.chat, now.id, now.revision) !== shown.data) throw new RevisionConflict(now);
      if (now) await storage.remove({ ...shown, data: now.data }, ...more);
    },
  };

  /** One that cannot be opened is left out: it must not keep the others from being read. */
  async function openAll(records: Awaited<ReturnType<ChatStorage["heads"]>>) {
    const opened = await Promise.all(records.map(async (record) => {
      const data = await open(record.data, "record", record.chat, record.id, record.revision).catch(() => undefined);
      return data === undefined ? [] : [{ ...record, data }];
    }));
    return opened.flat();
  }
}
