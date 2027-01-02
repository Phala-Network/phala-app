// Reading stored documents and local drafts is independent of the editor.
import { SESSION } from "./drafts";
import type { DocumentRecord } from "./records";
import type { ChatRecord, ChatStorage } from "./storage";
import { decode, documentIn, type StoredDocument, validDocument } from "./stored";
import type { Conversation } from "./types";

export interface Session extends DocumentRecord { window: string }

/** Leave damaged sessions and those of later versions alone. */
export function sessionIn(record: ChatRecord) {
  if (!record.chat.startsWith(SESSION)) return;
  try {
    const item = decode<Session>(record.data);
    if (typeof item.window === "string" && typeof item.chat === "string" && Number.isSafeInteger(item.revision)
      && item.revision >= 0 && validDocument(item.value) && SESSION + item.value.session === record.chat) return item;
  } catch { return; }
}

/** How many chats are read at once. */
const AT_ONCE = 200;

export async function documentBackup(storage: Pick<ChatStorage, "records">, chats: readonly Conversation[], mine: readonly DocumentRecord[], missed: boolean) {
  const found = new Map<string, StoredDocument[]>();
  const unread = new Set<string>();
  for (let from = 0; from < chats.length; from += AT_ONCE) {
    // All was read for the messages just now.
    const read = await storage.records(chats.slice(from, from + AT_ONCE).map(({ id }) => id), () => 0, true);
    for (const id of read.partial ?? []) unread.add(id);
    for (const record of read) {
      try {
        const value = record.id !== record.chat && documentIn(record);
        if (value && !value.erased) found.set(record.chat, [...found.get(record.chat) ?? [], value]);
      } catch { unread.add(record.chat); }
    }
  }
  for (const { chat: id, value } of mine) {
    const other = found.get(id)?.find((one) => one.id === value.id);
    if (other?.text !== value.text) found.set(id, [...found.get(id) ?? [], other ? { ...value, id: crypto.randomUUID(), copy: true } : value]);
  }
  return { missed, chats: chats.map((one) => found.has(one.id) ? { ...one, documents: found.get(one.id) } : one), unread };
}
