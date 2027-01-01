// Made-up rows in the form in which the old RedPill Chat stored them, and their package.
import { zipOf } from "../documents/zip-fixture";
import { toHex, utf8 } from "../service/bytes";

type Row = Record<string, unknown>;
const TIME = 1_770_000_000;

export function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Expected test data is missing.");
  return value;
}

export const said = (id: string, parentId: string | null, role: "user" | "assistant", content: string, more: Row = {}): [string, Row] => [id, {
  id, parentId, childrenIds: [], role, content, timestamp: TIME + Number(/\d+/.exec(id)?.[0] ?? 0), ...role === "assistant" ? { model: "old/model", modelName: "Old: Model", done: true } : { models: ["old/model"] }, ...more,
}];
/** A history with each message under its parent, as the browser wrote it. */
export function history(...messages: [string, Row][]): Row {
  const all = Object.fromEntries(messages.map(([id, message]) => [id, { ...message }]));
  for (const [id, { parentId }] of messages) {
    const parent = typeof parentId === "string" && all[parentId];
    if (parent) parent.childrenIds = [...Array.isArray(parent.childrenIds) ? parent.childrenIds : [], id];
  }
  return { messages: all, currentId: messages.at(-1)?.[0] };
}
/** What `GET /api/v1/chats/{id}` answers. */
export const oldRow = (id: string, title: string, chat: Row, more: Row = {}): Row => ({
  id, user_id: "u", title, chat: { title, models: ["old/model"], params: {}, files: [], tags: [], timestamp: TIME * 1000, ...chat }, created_at: TIME, updated_at: TIME + 100,
  share_id: null, archived: false, pinned: false, meta: {}, folder_id: null, encrypted_data: null, ...more,
});
export const plainChat = (id: string, title: string, chat: Row, more?: Row) => ({ row: oldRow(id, title, chat, more), opened: [] as Row[] });
/** A sealed chat that the page could open. The server leaves the title empty. */
export const openedChat = (id: string, title: string, sealed: Row, rest: Row = {}, column = "") =>
  ({ row: { ...oldRow(id, column, { title: undefined, ...rest }), encrypted_data: true }, opened: [{ title, history: sealed }] });

export interface OldData { chats: { row: Row; opened: Row[] }[]; unread?: Row[]; files?: Row[]; bytes?: Record<string, Uint8Array>; more?: Record<string, unknown>; manifest?: Row; corrupt?: string[] }
export async function packageOf({ chats, unread = [], files = [], bytes = {}, more = {}, manifest = {}, corrupt = [] }: OldData): Promise<Uint8Array> {
  const entries: Record<string, Uint8Array> = {
    ...Object.fromEntries(chats.map((chat) => [`chats/${String(chat.row.id)}.json`, utf8(JSON.stringify(chat))])),
    "files.json": utf8(JSON.stringify(files)), ...Object.fromEntries(Object.entries(bytes).map(([id, content]) => [`files/${id}`, content])),
    ...Object.fromEntries(Object.entries(more).map(([name, value]) => [name, utf8(JSON.stringify(value))])),
  };
  const sums = Object.fromEntries(await Promise.all(Object.entries(entries).map(async ([path, content]) =>
    [path, { size: content.length, sha256: corrupt.includes(path) ? "0".repeat(64) : toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", content as Uint8Array<ArrayBuffer>))) }])));
  return zipOf({ ...entries, "redpill-chats.json": utf8(JSON.stringify({
    format: "redpill-chats", version: 1, exportedAt: "2027-02-01T10:00:00.000Z", account: { id: "user_1", email: "a@example.com" }, part: 1, parts: 1,
    chats: [...chats.map(({ row }) => ({ id: row.id, part: 1 })), ...unread], entries: sums, ...manifest,
  })) });
}
