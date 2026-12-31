// The device's copy of the chats: what is asked of the service, and when.
import { expect, test } from "nsh/test";
import { memoryValues } from "../engine/storage";
import { type Bytes, randomBytes, toBase64, utf8 } from "./bytes";
import { vaultChats } from "./chats";
import { holdKey, newAccountKey, wrapChatKey } from "./keys";
import { createService, type VaultService } from "./service";
import { type ServicePlatform, Unanswered } from "./channel";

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

test("a copy that is too old is read again whole, and the service is told so on every further page", async () => {
  const asked: string[] = [];
  const answers: ([number, object] | undefined)[] = [
    [200, { cursor: 5, more: false, chats: [], records: [] }],
    [410, { error: { kind: "resync", message: "Too old." } }],
    [200, { cursor: 3, more: true, chats: [], records: [] }],
    [200, { cursor: 6, more: true, chats: [], records: [] }],
    [200, { cursor: 8, more: false, chats: [], records: [] }],
    [200, { cursor: 9, more: true, chats: [], records: [] }],
    [200, { cursor: 10, more: false, chats: [], records: [] }],
    [410, { error: { kind: "resync", message: "Too old." } }],
    [200, { cursor: 4, more: true, chats: [], records: [] }],
    undefined,
    [200, { cursor: 11, more: false, chats: [], records: [] }],
  ];
  const platform = {
    openChannel: () => ({
      confirm: async () => {},
      async send({ path }) {
        asked.push(path);
        const answer = answers.shift();
        if (!answer) throw new Unanswered();
        const [status, value] = answer;
        return { status, body: new Response(JSON.stringify(value)).body! };
      },
    }),
  } as Pick<ServicePlatform, "openChannel"> as ServicePlatform;
  const instance = "https://chat.example";
  const own = createService(platform, [instance], "one");
  const service: VaultService = { open: (ask) => own.open({ ...ask, instance }), send: (ask) => own.send({ ...ask, instance }), ask: (ask) => own.ask({ ...ask, instance }) };
  const key = await holdKey(newAccountKey(), { vault: VAULT, version: 1 });
  const chats = vaultChats({ service, key, cipher: { sealRecord: same, openRecord: same, sealBlob: same, openBlob: same }, copy: memoryValues() });
  for (let time = 0; time < 3; time++) await chats.heads();
  const from = (after: number, more = "") => `/v1/changes?after=${after}&summaries=true${more}`;
  // Only a read that began at 0 says it: one from a stored place has to hear that it is too old.
  expect(asked).toEqual([from(0), from(5), from(0), from(3, "&whole=true"), from(6, "&whole=true"), from(8), from(9)]);
  // After a lost answer the next read says it no more, as the service may have changed meanwhile.
  asked.length = 0;
  for (let time = 0; time < 2; time++) await chats.heads();
  expect(asked).toEqual([from(10), from(0), from(4, "&whole=true"), from(4)]);
});

test("a chat that is asked for before the wrap for a new account key is here stays readable", async () => {
  const chat = id(1);
  const raw = randomBytes(32);
  const keys = await Promise.all([1, 2].map((version) => holdKey(newAccountKey(), { vault: VAULT, version })));
  const wraps = await Promise.all(keys.map((key) => wrapChatKey(key, chat, raw)));
  const copy = memoryValues();
  /** The chats as one of the two keys opens them. */
  const withKey = (n: number, kept = copy) => vaultChats({
    key: keys[n]!, copy: kept, cipher: { sealRecord: same, openRecord: same, sealBlob: same, openBlob: same },
    service: {
      send: () => Promise.reject(new Error("Nothing is sent here.")),
      open: () => Promise.reject(new Error("Nothing is sent here.")),
      ask: async <T>() => ({
        cursor: n + 1, more: false, chats: [{ id: chat, deleted: false, wrapped_key: wraps[n], key_version: n + 1 }],
        records: [{ id: chat, chat_id: chat, revision: 1, ciphertext: toBase64(utf8("head")) }],
      }) as T,
    },
  });
  expect((await withKey(0).heads())[0]?.data).toBe("head");
  const chats = withKey(1);
  // As the list of links does, which does not wait for the chats.
  expect(toBase64((await chats.keyOf(chat))!)).toBe(toBase64(raw));
  expect((await chats.heads())[0]?.data).toBe("head");
  // And a chat that is read while the new wrap is being written.
  let read = 0;
  const late = withKey(1, { ...copy, getItem: async (at) => at === `chat/${chat}` && ++read === 1 ? JSON.stringify({ wrapped_key: wraps[0], key_version: 1 }) : copy.getItem(at) });
  expect((await late.record(chat, chat))?.data).toBe("head");
  expect(read).toBe(2);
});
