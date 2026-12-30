// The device's copy of the chats: what is asked of the service, and when.
import { expect, test } from "nsh/test";
import { memoryValues } from "../engine/storage";
import { type Bytes, randomBytes, toBase64, utf8 } from "./bytes";
import { vaultChats } from "./chats";
import { holdKey, newAccountKey, wrapChatKey } from "./keys";
import type { VaultService } from "./service";

const VAULT = "01941a00-0000-7000-8000-000000000001";
const id = (n: number) => `01941a00-0000-7000-8000-${String(n).padStart(12, "0")}`;
/** Encrypts nothing: only the requests count here. */
const same = async (_key: Uint8Array, _place: unknown, content: Uint8Array) => content as Bytes;

/** A service with so many chats of one message each, which gives 5 changes a page. */
async function vaultWith(count: number) {
  const key = await holdKey(newAccountKey(), { vault: VAULT, version: 1 });
  const changes = (await Promise.all(Array.from({ length: count }, async (_, n) => {
    const chat = id(n * 2);
    const record = (name: string, data: string) => ({ chats: [], records: [{ id: name, chat_id: chat, revision: 1, ciphertext: toBase64(utf8(data)) }] });
    return [
      { chats: [{ id: chat, deleted: false, wrapped_key: await wrapChatKey(key, chat, randomBytes(32)), key_version: 1 }], records: [] },
      record(id(n * 2 + 1), `text ${n}`), record(chat, `head ${n}`),
    ];
  }))).flat();
  const asked: string[] = [];
  const service: VaultService = {
    send: () => Promise.reject(new Error("Nothing is sent here.")),
    open: () => Promise.reject(new Error("Nothing is sent here.")),
    async ask<T>({ path }: { path: string }) {
      asked.push(path);
      const query = new URLSearchParams(path.split("?")[1]);
      const after = Number(query.get("after"));
      const until = Math.min(after + 5, changes.length);
      const page = changes.slice(after, until);
      const records = page.flatMap((change) => change.records)
        .filter((record) => query.has("chat") ? record.chat_id === query.get("chat") : !query.has("summaries") || record.id === record.chat_id);
      return { cursor: until, more: until < changes.length, chats: page.flatMap((change) => change.chats), records } as T;
    },
  };
  const chats = vaultChats({ service, key, cipher: { sealRecord: same, openRecord: same, sealBlob: same, openBlob: same }, copy: memoryValues() });
  return { chats, asked };
}

test("many chats are read with the pages of all changes, not with a request for each", async () => {
  const { chats, asked } = await vaultWith(10);
  const ids = (await chats.heads()).map(({ chat }) => chat);
  expect([ids.length, asked.length]).toEqual([10, 6]);
  const records = await chats.records(ids);
  expect(records.filter(({ data }) => data.startsWith("text")).length).toBe(10);
  expect(asked.slice(6).every((path) => !path.includes("chat=") && !path.includes("summaries"))).toBe(true);
  expect(asked.length).toBe(12);
  // From here on only what is new is asked for, also for one chat.
  expect((await chats.records([ids[3]!])).length).toBe(2);
  expect([asked.length, asked.at(-1)]).toEqual([13, `/v1/changes?after=30&chat=${ids[3]}`]);
  expect((await chats.records(ids)).length).toBe(20);
  expect(asked.length).toBe(14);
});
