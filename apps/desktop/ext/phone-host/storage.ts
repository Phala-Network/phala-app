// The chats kept on the phone, with the shape the shared UI expects
// (`ChatStorage` in src/nsh/chat/engine/storage.ts). Rust encrypts them.
import { PhoneChats, type PhoneRecord } from "phone-host";

/** `conflict` makes the error for a record that was written first: `RevisionConflict`. */
export function phoneStorage(account: string, conflict: (current: PhoneRecord) => Error) {
  const chats = new PhoneChats(account);
  return {
    heads: () => chats.heads(),
    records: (chat: string) => chats.records(chat),
    record: async (chat: string, id: string) => await chats.record(chat, id) ?? undefined,
    async write(record: PhoneRecord) {
      const current = await chats.write(record);
      if (current) throw conflict(current);
    },
    readBlob: async (chat: string, id: string) => await chats.readImage(chat, id) ?? undefined,
    writeBlob: (chat: string, id: string, data: string) => chats.writeImage(chat, id, data),
    remove: (chat: string) => chats.remove(chat),
    /** Forgets the account's chats on this phone. */
    clear: () => chats.clear(),
  };
}
