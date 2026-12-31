// The device's copy of the chats: what is asked of the service, and when.
import { expect, test } from "nsh/test";
import { type ChatStorage, type ManyValues, memoryValues, roomy, type SharedValues, staged, unshared } from "../engine/storage";
import { createChatEngine } from "../engine/engine";
import { idleService } from "../engine/fake-service";
import { deleteDate } from "../engine/auto-delete";
import { decode, encode, recordsOf } from "../engine/stored";
import { ChatError, type ChatSettings, type Conversation, type Memory } from "../engine/types";
import { createChatStore } from "../store";
import { type Bytes, fromBase64, fromUtf8, randomBytes, toBase64, utf8 } from "./bytes";
import { deletionsWaiting, vaultChats } from "./chats";
import { holdKey, newAccountKey, wrapChatKey } from "./keys";
import { createService, type VaultService } from "./service";
import { type ServicePlatform, Unanswered } from "./channel";

const VAULT = "01941a00-0000-7000-8000-000000000001";
const id = (n: number) => `01941a00-0000-7000-8000-${String(n).padStart(12, "0")}`;
/** Encrypts nothing: only the requests count here. */
const same = async (_key: Uint8Array, _place: unknown, content: Uint8Array) => content as Bytes;

/** A service with so many chats of one message each, which gives 5 changes a page. */
async function vaultWith(count: number, copy = memoryValues()) {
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
  const chats = vaultChats({ service, key, cipher: { sealRecord: same, openRecord: same, sealBlob: same, openBlob: same }, copy });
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

test("what is damaged in the copy is read from the service again, and nothing else is", async () => {
  const copy = memoryValues();
  const { chats, asked } = await vaultWith(3, copy);
  const texts = async () => [(await chats.heads()).map(({ data }) => data), (await chats.records([id(0)])).map(({ data }) => data).sort()];
  const all = await texts();
  await copy.setItem(`record/${id(0)}/${id(0)}`, "1 ?");
  await copy.setItem(`record/${id(2)}/${id(2)}`, "1 ?");
  await copy.setItem(`record/${id(0)}/${id(1)}`, "1 ?");
  asked.length = 0;
  expect(await texts()).toEqual(all);
  expect(asked.filter((path) => path.includes("after=0"))).toEqual([id(0), id(2)].map((chat) => `/v1/changes?after=0&chat=${chat}`));

  // Where not even the form is right, all is read again but what the user did here.
  await copy.setItem(`chat/${id(2)}`, "{");
  await copy.setItem(`waiting/${id(4)}`, JSON.stringify({ to: "remove", at: 1 }));
  expect((await chats.heads()).map(({ chat }) => chat)).toEqual([id(0), id(2)]);
});

test("without room on the device all goes on in memory, and what was there stays as it was", async () => {
  const values = memoryValues();
  let full = false;
  const told: string[] = [];
  const copy = roomy(unshared({ ...values, write: async (changes) => { if (full) throw new DOMException("No room.", "QuotaExceededError"); await values.write(changes); } }), () => told.push("full"));
  await copy.write([["a", "1"], ["b", "1"]]);
  full = true;
  expect(await copy.together(async (now) => { await now.setItem("a", "2"); await now.removeItem("b"); return now.keys(); })).toEqual(["a"]);
  await copy.setItem("c", "3");
  expect([await copy.getItem("a"), await copy.getItem("b"), await copy.entriesOf("")]).toEqual(["2", null, [["a", "2"], ["c", "3"]]]);
  full = false;
  await copy.setItem("d", "4");
  expect([await values.entriesOf(""), told]).toEqual([[["a", "1"], ["b", "1"]], ["full"]]);
  // Any other failure is told to whoever asked.
  await expect(copy.together(() => Promise.reject(new Error("Lost.")))).rejects.toThrow("Lost.");
  expect(await copy.getItem("d")).toBe("4");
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
  // After a lost answer the old copy is still there, and the next read begins with it.
  asked.length = 0;
  for (let time = 0; time < 2; time++) await chats.heads();
  expect(asked).toEqual([from(10), from(0), from(4, "&whole=true"), from(10)]);
});

/** One copy for several tabs, as a browser keeps it: steps take turns, and each takes a moment. */
function sharedCopy(values: ManyValues, moment: () => Promise<void>): SharedValues {
  let last: Promise<unknown> = Promise.resolve();
  const alone = new Map<string, Promise<unknown>>();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const done = last.then(moment).then(work);
    last = done.catch(() => {});
    return done;
  };
  return {
    getItem: (key) => inTurn(() => values.getItem(key)),
    setItem: (key, value) => inTurn(() => values.setItem(key, value)),
    removeItem: (key) => inTurn(() => values.removeItem(key)),
    keys: () => inTurn(() => values.keys()),
    getItems: (keys) => inTurn(() => values.getItems(keys)),
    keysOf: (...prefixes) => inTurn(() => values.keysOf(...prefixes)),
    entriesOf: (...prefixes) => inTurn(() => values.entriesOf(...prefixes)),
    write: (changes) => inTurn(() => values.write(changes)),
    together: (work) => inTurn(() => work(values)),
    alone(chat, work) {
      const done = (alone.get(chat) ?? Promise.resolve()).then(work);
      alone.set(chat, done.catch(() => {}));
      return done;
    },
  };
}

test("tabs that find their copy too old at the same moment all end with every chat whole", async () => {
  const key = await holdKey(newAccountKey(), { vault: VAULT, version: 1 });
  const wrapped = await wrapChatKey(key, id(0), randomBytes(32));
  const record = (name: string, data: string) => ({ id: name, chat_id: id(0), revision: 1, ciphertext: toBase64(utf8(data)) });
  // Of the first eight changes, what was deleted is not told any more.
  const PURGED = 8;
  const pages = [record(id(0), "head"), ...Array.from({ length: 8 }, (_, n) => record(id(n + 1), `text ${n}`))].map((one, n) => ({ seq: 2 + n * 2, one }));
  const LAST = pages.at(-1)!.seq;
  for (let round = 1; round <= 40; round++) {
    // The same times in every run, others in every round.
    let seed = round;
    const moment = (most: number) => new Promise<void>((resolve) => setTimeout(resolve, (seed = seed * 48271 % 2147483647) % most));
    let asked = 0;
    const platform = {
      openChannel: () => ({
        confirm: async () => {},
        async send({ path }) {
          asked++;
          const query = new URLSearchParams(path.split("?")[1]);
          const after = Number(query.get("after"));
          await moment(6);
          const old = after > 0 && after < PURGED && !query.has("whole");
          const next = pages.filter(({ seq }) => seq > after).slice(0, 3);
          const cursor = next.at(-1)?.seq ?? LAST;
          const value = old ? { error: { kind: "resync", message: "Too old." } } : {
            cursor, more: cursor < LAST, chats: after ? [] : [{ id: id(0), deleted: false, wrapped_key: wrapped, key_version: 1 }],
            records: next.map(({ one }) => one).filter((one) => !query.has("summaries") || one.id === one.chat_id),
          };
          return { status: old ? 410 : 200, body: new Response(JSON.stringify(value)).body! };
        },
      }),
    } as Pick<ServicePlatform, "openChannel"> as ServicePlatform;
    const instance = "https://chat.example";
    const values = memoryValues();
    for (const [name, value] of [
      ["cursor/", "1"], [`cursor/${id(0)}`, "1"],
      ...[id(0), id(20)].flatMap((chat) => [[`chat/${chat}`, JSON.stringify({ wrapped_key: wrapped, key_version: 1 })], [`record/${chat}/${chat}`, `1 ${toBase64(utf8("old"))}`]]),
    ] as [string, string][]) await values.setItem(name, value);
    const copy = sharedCopy(values, () => moment(2));
    const tab = () => {
      const own = createService(platform, [instance], "one");
      const service: VaultService = { open: (ask) => own.open({ ...ask, instance }), send: (ask) => own.send({ ...ask, instance }), ask: (ask) => own.ask({ ...ask, instance }) };
      return vaultChats({ service, key, cipher: { sealRecord: same, openRecord: same, sealBlob: same, openBlob: same }, copy });
    };
    const read = async (chats: ReturnType<typeof tab>) => {
      const heads = await chats.heads();
      return [heads.map(({ chat }) => chat), (await chats.records([id(0)])).length];
    };
    const whole = [[id(0)], pages.length];
    expect(await Promise.all([tab(), tab(), tab()].map(read))).toEqual([whole, whole, whole]);
    // None made another begin again and again.
    expect(asked < 60).toBe(true);
    expect(await read(tab())).toEqual(whole);
  }
});

const tooOld = { error: { kind: "resync", message: "Too old." } };

/** Two tabs with one copy, and a service whose answers `answer` gives by method and path. `before` comes before each step of the first one. */
async function twoTabs(kept: Record<string, string>, answer: (request: string) => Promise<unknown>, { moment = async () => {}, before = async () => {} } = {}) {
  const key = await holdKey(newAccountKey(), { vault: VAULT, version: 1 });
  const wrapped = { wrapped_key: await wrapChatKey(key, id(0), randomBytes(32)), key_version: 1 };
  const values = memoryValues();
  for (const [name, value] of Object.entries(kept)) await values.setItem(name, value);
  await values.setItem(`chat/${id(0)}`, JSON.stringify({ seq: 1, ...wrapped }));
  await values.setItem(`record/${id(0)}/${id(0)}`, `1 ${toBase64(utf8("head"))}`);
  const platform = {
    openChannel: () => ({
      confirm: async () => {},
      async send({ method, path }) {
        const value = await answer(`${method} ${path}`) ?? {};
        return { status: value === tooOld ? 410 : 200, body: new Response(JSON.stringify(value)).body! };
      },
    }),
  } as Pick<ServicePlatform, "openChannel"> as ServicePlatform;
  const instance = "https://chat.example";
  const own = createService(platform, [instance], "one");
  const service: VaultService = { open: (ask) => own.open({ ...ask, instance }), send: (ask) => own.send({ ...ask, instance }), ask: (ask) => own.ask({ ...ask, instance }) };
  const copy = sharedCopy(values, moment);
  const tab = (copy: SharedValues) => vaultChats({ service, key, cipher: { sealRecord: same, openRecord: same, sealBlob: same, openBlob: same }, copy });
  const first: SharedValues = {
    getItem: (key) => before().then(() => copy.getItem(key)), setItem: (key, value) => before().then(() => copy.setItem(key, value)),
    removeItem: (key) => before().then(() => copy.removeItem(key)), keys: () => before().then(copy.keys),
    getItems: (keys) => before().then(() => copy.getItems(keys)), keysOf: (...prefixes) => before().then(() => copy.keysOf(...prefixes)),
    entriesOf: (...prefixes) => before().then(() => copy.entriesOf(...prefixes)), write: (changes) => before().then(() => copy.write(changes)), together: (work) => before().then(() => copy.together(work)), alone: copy.alone,
  };
  return { one: tab(first), other: tab(copy), values, wrapped, key };
}

test("a chat that another tab learns is deleted does not come back with an answer from before", async () => {
  // Opened here for the first time, and read before with all chats.
  for (const mark of ["cursor/", "cursor/all"]) {
    let arrive = () => {};
    const late = new Promise<void>((resolve) => { arrive = resolve; });
    let gone = false;
    const { one, other, values, wrapped } = await twoTabs({ "cursor/": "5", [mark]: "5" }, async (request) => {
      if (request.includes("chat=")) {
        const records = [0, 1].map((n) => ({ id: id(n), chat_id: id(0), revision: 2, ciphertext: toBase64(utf8("late")) }));
        const page = { cursor: 6, more: false, chats: [{ id: id(0), seq: 6, deleted: false, ...wrapped }], records };
        if (!gone) await late;
        return page;
      }
      gone = true;
      return { cursor: 7, more: false, chats: [{ id: id(0), seq: 7, deleted: true }], records: [] };
    });
    const opening = one.records([id(0)]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect((await other.heads()).length).toBe(0);
    arrive();
    expect(await opening).toEqual([]);
    expect((await values.keys()).filter((name) => !name.startsWith("cursor/"))).toEqual([]);
  }
});

test("a late answer to one tab does not undo what another tab did since", async () => {
  let arrive = () => {};
  const late = new Promise<void>((resolve) => { arrive = resolve; });
  const { one, other, values, wrapped } = await twoTabs({ "cursor/": "1" }, async (request) => {
    if (request.startsWith("GET")) return { cursor: 1, more: false, chats: [], records: [] };
    if (request.startsWith("DELETE")) return { id: id(0), seq: 7, deleted: false, ...wrapped };
    if (!request.endsWith("/bin")) return undefined;
    await late;
    return { id: id(0), seq: 6, deleted: false, ...wrapped, binned_until: "2027-01-30T00:00:00Z" };
  }, { moment: () => new Promise((resolve) => setTimeout(resolve, 1)) });
  await one.bin(id(0));
  const restored = other.restore(id(0));
  await pause();
  arrive();
  await restored;
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect((await other.heads())[0]!.binnedUntil).toBe(undefined);
  // Both look at what is there before either writes.
  await Promise.all([other.write({ chat: id(0), id: id(1), revision: 3, data: "new" }), one.write({ chat: id(0), id: id(1), revision: 2, data: "old" })]);
  expect(await values.getItem(`record/${id(0)}/${id(1)}`)).toBe(`3 ${toBase64(utf8("new"))}`);
});

test("while a copy that is too old is replaced, no chat looks deleted or without its messages", async () => {
  let purged = 0;
  const wrapped = new Map<number, object>();
  const answer = async (request: string) => {
    const query = new URLSearchParams(request.split("?")[1]);
    const after = Number(query.get("after"));
    if (after > 0 && after < purged) return tooOld;
    const cursor = Math.max(9, purged);
    if (after) return { cursor, more: false, chats: [], records: [] };
    const chats = [0, 10].filter((chat) => !query.has("chat") || query.get("chat") === id(chat));
    return {
      cursor, more: false, chats: chats.map((chat) => ({ id: id(chat), seq: 2 + chat / 2, deleted: false, ...wrapped.get(chat) })),
      records: chats.flatMap((chat) => (query.has("summaries") ? [chat] : [chat, chat + 1]).map((n) => ({ id: id(n), chat_id: id(chat), revision: 1, ciphertext: toBase64(utf8("text")) }))),
    };
  };
  // Another tab replaces it with the list alone, between this one's read of all messages and its look at them.
  let replaced = false;
  const tabs = await twoTabs({}, answer, { before: async () => {
    if (replaced || await tabs.values.getItem("cursor/all") === null) return;
    replaced = true;
    purged = 20;
    await tabs.other.heads();
  } });
  for (const chat of [0, 10]) wrapped.set(chat, { wrapped_key: await wrapChatKey(tabs.key, id(chat), randomBytes(32)), key_version: 1 });
  expect([(await tabs.one.records([id(0), id(10)])).length, replaced]).toEqual([4, true]);
  // This one replaces it with the chat it opens.
  purged = 30;
  await tabs.one.records([id(0)]);
  const { changes: told } = await tabs.one.changes!();
  expect(told.map(({ chat, head }) => [chat, Boolean(head)]).sort()).toEqual([[id(0), true], [id(10), true]]);
});

/** A service with chats that other devices change too, and devices of the same account whose connection can go. */
async function devices(chats: number[]) {
  const key = await holdKey(newAccountKey(), { vault: VAULT, version: 1 });
  let seq = 0;
  const rows = new Map<string, { id: string; seq: number; deleted: boolean; binned_until?: string; delete_at?: string | null; wrapped_key?: string; key_version: number }>();
  const records = new Map<string, { id: string; chat_id: string; revision: number; ciphertext: string; seq: number }>();
  const say = (chat: number, n: number, revision: number, data: string) => void records.set(id(n), { id: id(n), chat_id: id(chat), revision, ciphertext: toBase64(utf8(data)), seq: ++seq });
  for (const chat of chats) {
    rows.set(id(chat), { id: id(chat), seq: ++seq, deleted: false, wrapped_key: await wrapChatKey(key, id(chat), randomBytes(32)), key_version: 1 });
    say(chat, chat, 1, "head");
    say(chat, chat + 1, 1, "text");
  }
  const asked: string[] = [];
  const act = async (method: string, path: string, body?: Uint8Array): Promise<[number, object]> => {
    const [, , , chat, part, record] = path.split("?")[0]!.split("/");
    if (chat === "delete-at") {
      const { chats: dates } = JSON.parse(new TextDecoder().decode(body)) as { chats: { id: string; delete_at: string | null }[] };
      for (const date of dates) rows.set(date.id, { ...rows.get(date.id)!, ...date, seq: ++seq });
      return [200, { chats: dates }];
    }
    const row = rows.get(chat ?? "");
    if (method !== "GET") asked.push(`${method} ${path}`);
    if (method === "GET") {
      const query = new URLSearchParams(path.split("?")[1]);
      if (query.has("wait")) await new Promise((resolve) => setTimeout(resolve, 5));
      const after = Number(query.get("after"));
      const only = query.get("chat");
      return [200, {
        cursor: seq, more: false, chats: [...rows.values()].filter((one) => one.seq > after && (!only || one.id === only)),
        records: [...records.values()].filter((one) => one.seq > after && !rows.get(one.chat_id)!.deleted && (!only || one.chat_id === only) && (!query.has("summaries") || one.id === one.chat_id)),
      }];
    }
    if (!row && method === "PUT" && !part) {
      rows.set(chat!, { ...JSON.parse(new TextDecoder().decode(body)), id: chat!, seq: ++seq, deleted: false });
      return [200, {}];
    }
    if (!row || row.deleted) return method === "DELETE" && !part ? [200, {}] : [404, { error: { kind: "notFound", message: "Gone." } }];
    if (part === "records") {
      const { revision, ciphertext } = JSON.parse(new TextDecoder().decode(body)) as { revision: number; ciphertext: string };
      const current = records.get(record!);
      if (revision !== (current?.revision ?? 0) + 1) return [409, { error: { kind: "conflict", message: "Not the next." }, current }];
      records.set(record!, { id: record!, chat_id: chat!, revision, ciphertext, seq: ++seq });
      return [200, {}];
    }
    if (!part && method === "PUT") return [409, { error: { kind: "conflict", message: "It is there." } }];
    if (!part) rows.set(row.id, { id: row.id, seq: ++seq, deleted: true, key_version: 1 });
    else if (Boolean(row.binned_until) !== (method === "PUT")) rows.set(row.id, { ...row, seq: ++seq, binned_until: method === "PUT" ? "2027-01-30T00:00:00Z" : undefined });
    return [200, rows.get(row.id)!];
  };
  const connection: { up: boolean; /** Nothing arrives, and nobody is told so. */ hangs?: boolean; answer?: (method: string, path: string) => Promise<void> | void } = { up: true };
  /** With no copy given, a device of its own, which is always online. */
  const tab = (copy?: SharedValues) => {
    const platform = {
      openChannel: () => ({
        confirm: async () => {},
        async send({ method, path, body }) {
          if (copy && !connection.up) throw new Unanswered();
          if (copy && connection.hangs) return new Promise(() => {});
          const [status, value] = await act(method, path, body);
          if (copy) await connection.answer?.(method, path);
          return { status, body: new Response(JSON.stringify(value)).body! };
        },
      }),
    } as Pick<ServicePlatform, "openChannel"> as ServicePlatform;
    const instance = "https://chat.example";
    const own = createService(platform, [instance], "one");
    const service: VaultService = { open: (ask) => own.open({ ...ask, instance }), send: (ask) => own.send({ ...ask, instance }), ask: (ask) => own.ask({ ...ask, instance }) };
    return vaultChats({ service, key, cipher: { sealRecord: same, openRecord: same, sealBlob: same, openBlob: same }, copy: copy ?? memoryValues() });
  };
  return { tab, rows, records, asked, connection };
}
const shown = async (chats: ReturnType<typeof vaultChats>) => (await chats.heads()).map(({ chat, binnedUntil }) => `${Number(chat.slice(-12))}${binnedUntil ? " in the bin" : ""}`).sort();
const pause = () => new Promise((resolve) => setTimeout(resolve, 30));
const aChat = (chat: number, about: Partial<Conversation> = {}): Conversation => ({
  id: id(chat), title: `About ${chat}`, createdAt: 1, updatedAt: 1, chosen: {}, ...about,
  messages: [{ role: "user", id: id(chat + 1), parentId: null, createdAt: 1, parts: [{ type: "text", text: "Hello" }] }],
});

test("what is deleted without a connection is gone here at once and after a restart, and at the service once it can be asked", async () => {
  const { tab, rows, asked, connection } = await devices([10, 20, 30]);
  const values = memoryValues();
  const copy = sharedCopy(values, async () => {});
  const first = tab(copy);
  const other = tab(copy);
  await Promise.all([first.heads(), other.heads()]);
  await first.records([id(10), id(20), id(30)]);
  connection.up = false;
  await first.remove(id(10));
  await first.bin(id(20));
  expect([await shown(first), await deletionsWaiting(copy)]).toEqual([["20 in the bin", "30"], 2]);
  expect((await other.changes!()).changes.map(({ chat, head }) => [chat, Boolean(head?.binnedUntil)])).toEqual([[id(20), true], [id(10), false]]);
  // Nothing of it stays, but that it is to be deleted.
  expect((await values.keys()).filter((name) => name.includes(id(10)))).toEqual([`waiting/${id(10)}`]);
  expect(Object.keys(JSON.parse((await values.getItem(`waiting/${id(10)}`))!)).sort()).toEqual(["at", "to"]);

  // The app was closed. Two tabs open, and one of them does it.
  const again = [tab(copy), tab(copy)] as const;
  expect(await shown(again[0])).toEqual(["20 in the bin", "30"]);
  expect(asked).toEqual([]);
  connection.up = true;
  await Promise.all(again.map(async (one) => { await one.heads(); await one.changes!(); }));
  await pause();
  expect([asked, rows.get(id(10))!.deleted, Boolean(rows.get(id(20))!.binned_until)]).toEqual([[`DELETE /v1/chats/${id(10)}`, `PUT /v1/chats/${id(20)}/bin`], true, true]);
  expect([await shown(again[1]), await deletionsWaiting(copy), (await values.keys()).filter((name) => name.startsWith("waiting/"))]).toEqual([["20 in the bin", "30"], 0, []]);
});

test("what was deleted without a connection is sent while a question for changes still waits", async () => {
  const { tab, asked, connection } = await devices([10]);
  const here = tab(sharedCopy(memoryValues(), async () => {}));
  await here.heads();
  connection.answer = (method) => method === "GET" ? new Promise(() => {}) : undefined;
  void here.changes!();
  await pause();
  connection.up = false;
  await here.remove(id(10));
  await pause();
  asked.length = 0;
  connection.up = true;
  await here.deliver!();
  await pause();
  expect(asked).toEqual([`DELETE /v1/chats/${id(10)}`]);
});

/** As a browser's database: the work is called at once, and what it reads and writes waits for the steps before it. `full`: there is no room. */
function database(values: ManyValues, state: { full: boolean }): SharedValues {
  let last: Promise<unknown> = Promise.resolve();
  return {
    ...values, alone: (_chat, work) => work(),
    together(work) {
      const turn = last;
      const inTurn = async <T>(task: () => Promise<T>) => { await turn; return task(); };
      const done = work({
        getItem: (key) => inTurn(() => values.getItem(key)), getItems: (keys) => inTurn(() => values.getItems(keys)),
        setItem: (key, value) => inTurn(() => values.setItem(key, value)), removeItem: (key) => inTurn(() => values.removeItem(key)), keys: () => inTurn(() => values.keys()),
        keysOf: (...prefixes) => inTurn(() => values.keysOf(...prefixes)), entriesOf: (...prefixes) => inTurn(() => values.entriesOf(...prefixes)),
        write: (changes) => inTurn(async () => { if (state.full) throw new DOMException("No room.", "QuotaExceededError"); await values.write(changes); }),
      });
      last = Promise.all([turn, done.catch(() => {})]);
      return done;
    },
  };
}

test("without room, chats that are deleted at the same moment all go, or none is said to be", async () => {
  for (const before of [false, true]) {
    const { tab, rows, connection } = await devices([10, 20, 30, 40]);
    const state = { full: false };
    const here = tab(roomy(database(memoryValues(), state), () => {}, "cursor/"));
    await here.heads();
    state.full = true;
    if (before) await here.bin(id(40));
    const at = [10, 20, 30].map(id);
    connection.up = false;
    expect((await Promise.allSettled(at.map((chat) => here.bin(chat)))).map(({ status }) => status)).toEqual(["rejected", "rejected", "rejected"]);
    connection.up = true;
    await Promise.all(at.map((chat) => here.bin(chat)));
    expect(at.map((chat) => Boolean(rows.get(chat)!.binned_until))).toEqual([true, true, true]);
  }
});

test("without room, how far the copy goes is not moved by a tab that finds some", async () => {
  const values = memoryValues();
  const state = { full: false };
  const here = roomy(database(values, state), () => {}, "cursor/");
  await here.write([["cursor/", "1"], ["a", "1"]]);
  state.full = true;
  await here.setItem("a", "2");
  await values.write([["cursor/", "9"], ["a", "3"]]);
  expect([await here.getItem("cursor/"), await here.getItem("a")]).toEqual(["1", "2"]);
});

test("without room to note a deletion it only counts once the service has it", async () => {
  const { tab, rows, connection } = await devices([10, 20, 30]);
  const values = memoryValues();
  let full = false;
  const write = async (changes: Parameters<ManyValues["write"]>[0]) => { if (full) throw new DOMException("No room.", "QuotaExceededError"); await values.write(changes); };
  const here = tab(roomy(unshared({ ...values, write }), () => {}));
  await here.heads();
  full = true;
  await here.bin(id(30));
  expect(Boolean(rows.get(id(30))!.binned_until)).toBe(true);
  connection.up = false;
  await expect(here.bin(id(10))).rejects.toThrow();
  await expect(here.remove(id(20))).rejects.toThrow();
  connection.up = true;
  await here.changes!();
  await pause();
  // The one stays in the list, and the other was still meant.
  expect([Boolean(rows.get(id(10))!.binned_until), rows.get(id(20))!.deleted, await shown(here)]).toEqual([false, true, ["10", "30 in the bin"]]);
});

test("the last thing a person did to a chat here is done, whether the answer to the one before came, is late or is lost", async () => {
  const presses = ["bin", "restore", "remove"] as const;
  const wrong: unknown[] = [];
  const press = (one: ChatStorage, what: (typeof presses)[number], chat: string) => one[what](chat).catch(() => {});
  await Promise.all([false, true].flatMap((binned) => presses.flatMap((first) => presses.flatMap((second) => (["there", "late", "lost"] as const).map(async (answer) => {
    const { tab, rows, asked, connection } = await devices([10, 20]);
    if (binned) await tab().bin(id(10));
    await pause();
    asked.length = 0;
    const here = tab(sharedCopy(memoryValues(), async () => {}));
    await here.heads();
    let go = () => {};
    const late = new Promise<void>((resolve) => { go = resolve; });
    if (answer !== "there") connection.answer = async (method) => {
      if (method === "GET") return;
      connection.answer = undefined;
      if (answer === "late") return late;
      connection.up = false;
      throw new Unanswered();
    };
    const pressed = press(here, first, id(10));
    await pause();
    const next = press(here, second, id(10));
    // The list is read meanwhile.
    if (answer !== "lost") await here.changes!();
    go();
    await Promise.all([pressed, next]);
    connection.up = true;
    await here.changes!();
    await pause();
    const last = first === "remove" ? first : second;
    const found = [rows.get(id(10))!.deleted, Boolean(rows.get(id(10))!.binned_until), await shown(here)];
    const wanted = [last === "remove", last === "bin", last === "remove" ? ["20"] : last === "bin" ? ["10 in the bin", "20"] : ["10", "20"]];
    if (JSON.stringify(found) !== JSON.stringify(wanted)) wrong.push({ binned, first, second, answer, found, asked });
  })))));
  expect(wrong).toEqual([]);
});

test("what a person deleted for good goes, also when another device wrote in it, or took it out of the bin, since", async () => {
  const { tab, rows, connection } = await devices([10, 20, 30]);
  const elsewhere = tab();
  await elsewhere.heads();
  await elsewhere.bin(id(20));
  await pause();
  const here = tab(sharedCopy(memoryValues(), async () => {}));
  await here.heads();
  connection.up = false;
  for (const chat of [10, 20]) await here.remove(id(chat));
  await elsewhere.write({ chat: id(10), id: id(10), revision: 2, data: "newer" });
  await elsewhere.restore(id(20));
  connection.up = true;
  await here.changes!();
  await pause();
  expect([[10, 20, 30].map((chat) => rows.get(id(chat))!.deleted), await shown(here)]).toEqual([[true, true, false], ["30"]]);
});

test("a deletion waits for what is being written to the chat, and one that the service refuses keeps no other from going", async () => {
  const { tab, rows, asked, connection } = await devices([10, 20, 30]);
  const here = tab(sharedCopy(memoryValues(), async () => {}));
  await here.heads();
  const writing = here.write({ chat: id(10), id: id(10), revision: 2, data: "renamed" });
  await here.remove(id(10), writing);
  await pause();
  expect([asked.map((one) => one.split(" ")[0]), await shown(here)]).toEqual([["PUT", "DELETE"], ["20", "30"]]);
  connection.answer = (method, path) => { if (path.endsWith(id(20))) throw new ChatError("forbidden", "Broken."); };
  await here.remove(id(20));
  await here.remove(id(30));
  await pause();
  expect(rows.get(id(30))!.deleted).toBe(true);
});

test("a chat is taken out of the bin, and while its answer is late or lost all else goes on, here and in other tabs", async () => {
  const presses = {
    "bin another": (engine) => engine.bin(id(20)), "delete another": (engine) => engine.remove(id(20)),
    "delete it": (engine) => engine.remove(id(10)), "delete all": (engine) => engine.removeAll(),
  } satisfies Record<string, (engine: ReturnType<typeof createChatEngine>) => unknown>;
  const found = await Promise.all([false, true].flatMap((lost) => Object.entries(presses).map(async ([name, press]) => {
    const { tab, rows, records, connection } = await devices([]);
    const elsewhere = tab();
    for (const chat of [10, 20, 30, 40]) for (const record of recordsOf(aChat(chat))) await elsewhere.write(record);
    await elsewhere.bin(id(10));
    await pause();
    const copy = sharedCopy(memoryValues(), async () => {});
    const engine = createChatEngine({ transport: idleService(), storage: tab(copy), account: VAULT, device: memoryValues(), onChange: () => {} });
    await engine.load();
    let go = () => {};
    const late = new Promise<void>((resolve) => { go = resolve; });
    connection.answer = (method, path) => {
      if (method !== "DELETE" || !path.endsWith("/bin")) return;
      connection.answer = undefined;
      return lost ? late.then(() => { throw new Unanswered(); }) : late;
    };
    const restored = engine.restore(id(10));
    await pause();
    press(engine);
    // Neither what is saved nor another tab waits for the answer.
    engine.setInstructions("Be brief.");
    if (name !== "delete all") await tab(copy).remove(id(40));
    await pause();
    const meanwhile = [records.has(VAULT), rows.get(id(40))!.deleted];
    go();
    const result = await restored;
    // What was not answered goes with the next look for changes.
    await tab(copy).changes!();
    await pause();
    engine.dispose();
    return [name, lost, ...meanwhile, result, [10, 20, 30].map((chat) => rows.get(id(chat))!.deleted ? "deleted" : rows.get(id(chat))!.binned_until ? "bin" : "list")];
  })));
  expect(found).toEqual([false, true].flatMap((lost) => [
    ["bin another", lost, true, true, "restored", ["list", "bin", "list"]], ["delete another", lost, true, true, "restored", ["list", "deleted", "list"]],
    ["delete it", lost, true, true, "gone", ["deleted", "list", "list"]], ["delete all", lost, true, true, "gone", ["deleted", "deleted", "deleted"]],
  ]));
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

test("a deletion that this device could not note at first is noted when it is tried again, and is sent", async () => {
  const { tab, rows } = await devices([10, 20]);
  const copy = sharedCopy(memoryValues(), async () => {});
  let full = false;
  const here = tab({ ...copy, together: (work) => full ? Promise.reject(new Error("The disk is full.")) : copy.together(work) });
  await here.heads();
  full = true;
  await expect(here.remove(id(10), Promise.resolve())).rejects.toThrow("The disk is full.");
  full = false;
  await here.remove(id(10));
  await pause();
  expect([rows.get(id(10))!.deleted, await deletionsWaiting(copy), await shown(here)]).toEqual([true, 0, ["20"]]);
});

test("a step reads what it wrote, writes all of it at once at its end with the last change last, and nothing when it fails", async () => {
  const values = memoryValues();
  await values.write([["cursor/", "1"], ["record/a/a", "old"], ["record/a/b", "old"]]);
  const written: string[] = [];
  const watched: ManyValues = { ...values, write: async (changes) => { written.push(changes.map(([key, value]) => `${key}=${value}`).join(" ")); await values.write(changes); } };
  const found = await staged(watched, async (now) => {
    await now.setItem("cursor/", "2");
    await now.removeItem("record/a/a");
    await now.setItem("record/a/c", "new");
    await now.setItem("cursor/", "3");
    return [await now.getItem("cursor/"), await now.keysOf("record/a/"), await now.entriesOf("record/a/", "cursor/")];
  });
  expect(found).toEqual(["3", ["record/a/b", "record/a/c"], [["cursor/", "3"], ["record/a/b", "old"], ["record/a/c", "new"]]]);
  expect(written).toEqual(["record/a/a=null record/a/c=new cursor/=3"]);
  await expect(staged(watched, async (now) => { await now.setItem("cursor/", "4"); throw new Error("Lost."); })).rejects.toThrow("Lost.");
  expect([await values.getItem("cursor/"), written.length]).toEqual(["3", 1]);
});

test("the list shows as this device has it while the service is slow, and what is newer comes with the first look for changes", async () => {
  const { tab, connection } = await devices([100, 102]);
  const copy = unshared(memoryValues());
  await tab(copy).heads();
  await tab().write({ chat: id(104), id: id(104), revision: 1, data: "head" });
  let answer = () => {};
  const slow = new Promise<void>((resolve) => { answer = resolve; });
  const paths: string[] = [];
  connection.answer = (_, path) => { paths.push(path); return slow; };
  const chats = tab(copy);
  expect((await chats.heads(true)).map(({ chat }) => chat)).toEqual([id(100), id(102)]);
  // A chat that was not opened here yet has nothing to show, and one that was does.
  expect(await chats.records([id(100)], undefined, true)).toEqual([]);
  const news = chats.changes!();
  answer();
  expect((await news).changes.map(({ chat }) => chat)).toEqual([id(104)]);
  expect(paths.length).toBe(1);
  await chats.records([id(100)]);
  expect((await chats.records([id(100)], undefined, true)).length).toBe(2);
  expect(paths.length).toBe(2);
});

test("what was done on this device is told before the service is asked, and not as if it had been heard, though another request hears it meanwhile", async () => {
  for (const other of [false, true]) {
    const { tab } = await devices([100, 102]);
    const values = unshared(memoryValues());
    await tab(values).heads();
    await tab().write({ chat: id(104), id: id(104), revision: 1, data: "head" });
    // Right after the look at the copy, before its result is told.
    let then: (() => Promise<unknown>) | undefined;
    const chats = tab({ ...values, async together(work) {
      const done = await values.together(work);
      const next = then;
      then = undefined;
      await next?.();
      return done;
    } });
    await chats.heads(true);
    await tab(values).bin(id(100));
    if (other) then = () => chats.heads();
    const first = await chats.changes!();
    expect([first.heard, first.changes.map(({ chat }) => chat)]).toEqual([false, [id(100)]]);
    // That the bin has it by now may also be told first.
    const told = [];
    for (let heard = false; !heard && told.length < 10;) {
      const next = await chats.changes!();
      told.push(...next.changes.map(({ chat }) => chat));
      heard = next.heard;
    }
    expect(told).toContain(id(104));
  }
});

test("that the service was heard is told at once, also when another request heard it and nothing is new", async () => {
  const { tab, connection } = await devices([100]);
  const copy = unshared(memoryValues());
  await tab(copy).heads();
  const paths: string[] = [];
  connection.answer = (_, path) => { paths.push(path); };
  const chats = tab(copy);
  await chats.heads(true);
  await chats.sync!();
  await chats.heads(true);
  expect(await chats.changes!()).toEqual({ changes: [], heard: true });
  expect(paths.filter((path) => path.includes("wait="))).toEqual([]);
  await chats.changes!();
  expect(paths.filter((path) => path.includes("wait=")).length).toBe(1);
});

test("while the list cannot be read, no date to delete a chat comes from what this device had, though a change of its own waits", async () => {
  const DAY = 24 * 60 * 60 * 1000;
  const { tab, rows, records, connection } = await devices([]);
  const elsewhere = tab();
  const [then, now] = [Date.now() - 10 * DAY, Date.now()];
  for (const record of recordsOf(aChat(10, { updatedAt: then }))) await elsewhere.write(record);
  await elsewhere.write({ chat: VAULT, id: VAULT, revision: 1, data: encode({ instructions: "", autoDeleteDays: 30 }) });
  const copy = sharedCopy(memoryValues(), async () => {});
  const open = async () => {
    const engine = createChatEngine({ transport: idleService(), storage: tab(copy), account: VAULT, device: memoryValues(), retryDelay: () => 10, onChange: () => {} });
    await Promise.all([engine.load(), engine.verify()]);
    return engine;
  };
  await tab(copy).heads();
  connection.up = false;
  const first = await open();
  first.pin(id(10), true);
  await pause();
  first.dispose();

  // Another device wrote in the chat, which gave it a later date.
  const later = deleteDate({ updatedAt: now }, 30, now)!;
  const { revision, ciphertext } = records.get(id(10))!;
  await elsewhere.write({ chat: id(10), id: id(10), revision: revision + 1, data: encode({ ...decode<Conversation>(fromUtf8(fromBase64(ciphertext))), updatedAt: now }) });
  await elsewhere.setDeleteDates([{ chat: id(10), deleteAt: later }]);
  const dates: string[] = [];
  let lost = true;
  connection.up = true;
  connection.answer = (method, path) => {
    if (path.endsWith("/delete-at")) dates.push(path);
    if (lost && method === "GET") throw new Unanswered();
  };
  const second = await open();
  await pause();
  expect(second.state().conversations.find((chat) => chat.id === id(10))!.pinned).toBe(true);
  expect([dates, Date.parse(rows.get(id(10))!.delete_at!)]).toEqual([[], later]);
  lost = false;
  for (let tries = 0; tries < 100 && second.waits(); tries++) await pause();
  await second.saved();
  expect([dates, Date.parse(rows.get(id(10))!.delete_at!)]).toEqual([[], later]);
  second.dispose();
});

test("a page of many chats is kept with one write, and the list and a search read them with a few", async () => {
  const { tab } = await devices(Array.from({ length: 40 }, (_, n) => 100 + 2 * n));
  const count = { reads: 0, writes: 0 };
  const counted = (values: ManyValues): ManyValues => ({
    getItem: (key) => { count.reads++; return values.getItem(key); }, setItem: (key, value) => { count.writes++; return values.setItem(key, value); },
    removeItem: (key) => { count.writes++; return values.removeItem(key); }, keys: () => { count.reads++; return values.keys(); },
    getItems: (keys) => { count.reads++; return values.getItems(keys); }, keysOf: (...prefixes) => { count.reads++; return values.keysOf(...prefixes); },
    entriesOf: (...prefixes) => { count.reads++; return values.entriesOf(...prefixes); }, write: (changes) => { count.writes++; return values.write(changes); },
  });
  const values = memoryValues();
  const here = tab({ ...counted(values), together: (work) => work(counted(values)), alone: (_chat, work) => work() });
  expect((await here.heads()).length).toBe(40);
  expect(count.writes).toBe(1);
  expect((await here.records(Array.from({ length: 40 }, (_, n) => id(100 + 2 * n)))).length).toBe(80);
  expect(count.writes).toBe(2);
  expect(count.reads).toBeLessThan(40);
});

test("a change reads the chats that changed and not the whole list, and no tab misses one that another tab read first", async () => {
  const { tab, rows, connection } = await devices(Array.from({ length: 40 }, (_, n) => 100 + 2 * n));
  const values = memoryValues();
  const lists = { one: 0, two: 0 };
  const seen = (name: "one" | "two"): SharedValues => {
    const counted: ManyValues = { ...values, entriesOf: (...prefixes) => { if (prefixes.includes("chat/")) lists[name]++; return values.entriesOf(...prefixes); } };
    return unshared(counted);
  };
  const [one, two, far] = [tab(seen("one")), tab(seen("two")), tab()];
  for (const chats of [one, two, far]) await chats.heads();
  const news = async (chats: ChatStorage) => (await chats.changes!()).changes.map(({ chat, head }) => `${chat.slice(-3)} ${head ? `${head.data}${head.binnedUntil ? " in the bin" : ""}` : "gone"}`).sort();
  const write = (n: number, revision: number, data: string) => far.write({ chat: id(n), id: id(n), revision, data });

  // The first look asks the service, and finds nothing.
  expect(await news(one)).toEqual([]);
  lists.one = 0;
  await write(100, 2, "renamed");
  await write(200, 1, "new");
  await far.remove(id(102));
  while (!rows.get(id(102))!.deleted) await new Promise((resolve) => setTimeout(resolve, 1));
  expect([await news(one), lists.one]).toEqual([["100 renamed", "102 gone", "200 new"], 0]);
  // The other tab finds it in the copy.
  expect(await news(two)).toEqual(["100 renamed", "102 gone", "200 new"]);

  // Now the other one reads first, also one chat alone.
  await write(100, 3, "again");
  await write(104, 2, "second");
  await two.records([id(104)]);
  expect([await news(two), await news(two)]).toEqual([["104 second"], ["100 again"]]);
  expect(await news(one)).toEqual(["100 again", "104 second"]);
  await write(106, 2, "third");
  await one.records([id(106)]);
  await two.records([id(106)]);
  expect([await news(one), await news(two)]).toEqual([["106 third"], ["106 third"]]);

  // What one tab does without a connection, the other shows, and takes back.
  connection.up = false;
  await two.bin(id(108));
  await two.remove(id(110));
  expect(await news(one)).toEqual(["108 head in the bin", "110 gone"]);
  await two.restore(id(108));
  expect(await news(one)).toEqual(["108 head"]);
});

/** As the files of an app: every way there takes a moment, and what is written goes one after another. */
function files(): ManyValues {
  const values = memoryValues();
  const moment = (ms = 1) => new Promise((resolve) => setTimeout(resolve, ms));
  return {
    getItem: (key) => moment().then(() => values.getItem(key)), setItem: (key, value) => moment().then(() => values.setItem(key, value)),
    removeItem: (key) => moment().then(() => values.removeItem(key)), keys: () => moment().then(() => values.keys()),
    getItems: (keys) => moment().then(() => values.getItems(keys)), keysOf: (...prefixes) => moment().then(() => values.keysOf(...prefixes)),
    entriesOf: (...prefixes) => moment().then(() => values.entriesOf(...prefixes)),
    write: async (changes) => { for (const change of changes) { await moment(0.2); await values.write([change]); } },
  };
}

test("in an app, what is deleted while a search still keeps what it read does not come back", async () => {
  const chats = Array.from({ length: 20 }, (_, n) => 100 + 2 * n);
  const left = await Promise.all(Array.from({ length: 16 }, async (_, moment) => {
    const { tab, connection } = await devices(chats);
    const copy = files();
    const here = tab(unshared(copy));
    await here.heads();
    const search = here.records(chats.map(id)).catch(() => []);
    await new Promise((resolve) => setTimeout(resolve, 2 * moment));
    connection.up = false;
    await here.remove(id(100));
    await search;
    return (await copy.keys()).filter((key) => key.includes(id(100)));
  }));
  expect(left).toEqual(left.map(() => [`waiting/${id(100)}`]));
});

test("in an app, a chat deleted for good right after it went into the bin is deleted, whenever the answer to the bin comes", async () => {
  const deleted = await Promise.all(Array.from({ length: 12 }, async (_, moment) => {
    const { tab, rows } = await devices([10, 20]);
    const here = tab(unshared(files()));
    await here.heads();
    await here.bin(id(10));
    await new Promise((resolve) => setTimeout(resolve, moment));
    await here.remove(id(10));
    await pause();
    await pause();
    return rows.get(id(10))!.deleted;
  }));
  expect(deleted).toEqual(deleted.map(() => true));
});

test("what is changed in the list holds after a restart, though the service had not answered, beside what another device changed", async () => {
  const changes = {
    renamed: [(engine) => engine.rename(id(10), "Mine"), { title: "Mine", renamed: true, pinned: true }],
    unpinned: [(engine) => engine.pin(id(10), false), { title: "About 10" }],
    archived: [(engine) => engine.archive(id(10), true), { title: "About 10", archived: true }],
    moved: [(engine) => engine.setProject(id(10), id(90)), { title: "About 10", pinned: true, project: id(90) }],
  } satisfies Record<string, [(engine: ReturnType<typeof createChatEngine>) => void, object]>;
  const seen = ({ title, renamed, pinned, archived, project }: Partial<Conversation>) => JSON.parse(JSON.stringify({ title, renamed, pinned, archived, project }));
  // The app ends while the answer is late, or there is no connection.
  for (const late of [true, false]) for (const [change, expected] of Object.values(changes)) {
    const { tab, records, connection } = await devices([]);
    const elsewhere = tab();
    for (const record of recordsOf(aChat(10, { pinned: true }))) await elsewhere.write(record);
    const values = memoryValues();
    const copy = sharedCopy(values, async () => {});
    const open = async () => {
      const engine = createChatEngine({ transport: idleService(), storage: tab(copy), account: VAULT, device: memoryValues(), retryDelay: () => 10, onChange: () => {} });
      await Promise.all([engine.load(), engine.verify()]);
      return engine;
    };
    const chat = (engine: ReturnType<typeof createChatEngine>) => engine.state().conversations.find((one) => one.id === id(10))!;
    const stored = () => decode<Conversation>(fromUtf8(fromBase64(records.get(id(10))!.ciphertext)));
    const first = await open();
    connection.hangs = late;
    connection.up = late;
    change(first);
    await pause();
    // It waits here, and nobody is told that it is lost.
    expect(first.state().history.unsaved).toBe(undefined);
    first.dispose();
    expect(stored().title).toBe("About 10");

    connection.up = false;
    connection.hangs = false;
    const second = await open();
    expect(seen(chat(second))).toEqual(expected);
    // Meanwhile another device searches the web in this chat.
    const { revision, ciphertext } = records.get(id(10))!;
    await elsewhere.write({ chat: id(10), id: id(10), revision: revision + 1, data: encode({ ...decode<Conversation>(fromUtf8(fromBase64(ciphertext))), search: true }) });
    connection.up = true;
    for (let tries = 0; tries < 100 && (await values.keysOf("noted/")).length; tries++) await pause();
    await second.saved();
    expect([seen(stored()), stored().search]).toEqual([expected, true]);
    expect([seen(chat(second)), await values.keysOf("noted/")]).toEqual([expected, []]);
    second.dispose();
  }
});

test("without room on the device a change in the list that is not stored is not called saved", async () => {
  const { tab, connection } = await devices([]);
  const elsewhere = tab();
  for (const record of recordsOf(aChat(10))) await elsewhere.write(record);
  const state = { full: false };
  const copy = roomy(database(memoryValues(), state), () => {}, "cursor/");
  const engine = createChatEngine({ transport: idleService(), storage: tab(copy), account: VAULT, device: memoryValues(), retryDelay: () => 10, onChange: () => {} });
  await Promise.all([engine.load(), engine.verify()]);
  state.full = true;
  connection.up = false;
  engine.rename(id(10), "Mine");
  await engine.saved();
  expect(engine.state().history.unsaved).toBe(true);
  connection.up = true;
  for (let tries = 0; tries < 100 && engine.state().history.unsaved; tries++) await pause();
  expect(engine.state().history.unsaved).toBe(undefined);
  engine.dispose();
});

test("a computer deleted without a connection waits for the service, also after a restart, and is not called deleted before", async () => {
  const { tab, rows, asked, connection } = await devices([]);
  await tab().write({ chat: id(40), id: id(40), revision: 1, data: encode({ kind: "computer", files: { size: 7, savedAt: 9 } }) });
  const copy = sharedCopy(memoryValues(), async () => {});
  const open = async () => {
    const engine = createChatEngine({ transport: idleService(), storage: tab(copy), account: VAULT, device: memoryValues(), retryDelay: () => 10, onChange: () => {} });
    await Promise.all([engine.load(), engine.verify()]);
    return engine;
  };
  const about = (engine: ReturnType<typeof createChatEngine>) => [Boolean(engine.state().computer), engine.state().computerWaits];
  const first = await open();
  for (let tries = 0; tries < 100 && !first.state().computer; tries++) await pause();
  expect(about(first)).toEqual([true, undefined]);
  connection.up = false;
  expect(await first.removeComputer()).toBe("kept");
  expect(about(first)).toEqual([false, "kept"]);
  first.dispose();

  const second = await open();
  expect([about(second), rows.get(id(40))!.deleted]).toEqual([[false, "kept"], false]);
  connection.up = true;
  for (let tries = 0; tries < 100 && second.state().computerWaits; tries++) await pause();
  expect([about(second), rows.get(id(40))!.deleted]).toEqual([[false, undefined], true]);
  expect(asked.filter((line) => line.startsWith("DELETE"))).toEqual([`DELETE /v1/chats/${id(40)}`]);
  second.dispose();

  // With a connection it is done when the answer says so.
  await tab().write({ chat: id(50), id: id(50), revision: 1, data: encode({ kind: "computer" }) });
  const third = await open();
  for (let tries = 0; tries < 100 && !third.state().computer; tries++) await pause();
  expect([await third.removeComputer(), about(third), rows.get(id(50))!.deleted]).toEqual([undefined, [false, undefined], true]);
  third.dispose();
});

test("without room to note it, a computer is deleted only as long as the page is open, and the app says so", async () => {
  const { tab, rows, connection } = await devices([]);
  await tab().write({ chat: id(40), id: id(40), revision: 1, data: encode({ kind: "computer", files: { size: 7, savedAt: 9 } }) });
  const values = memoryValues();
  const state = { full: false };
  const open = async () => {
    const engine = createChatEngine({ transport: idleService(), storage: tab(roomy(database(values, state), () => {}, "cursor/")), account: VAULT, device: memoryValues(), retryDelay: () => 10, onChange: () => {} });
    await Promise.all([engine.load(), engine.verify()]);
    for (let tries = 0; tries < 100 && !engine.state().computer; tries++) await pause();
    return engine;
  };
  const about = (engine: ReturnType<typeof createChatEngine>) => [Boolean(engine.state().computer), engine.state().computerWaits];
  const closed = await open();
  state.full = true;
  connection.up = false;
  expect([await closed.removeComputer(), about(closed)]).toEqual(["page", [false, "page"]]);
  closed.dispose();

  // The page was closed before there was a connection.
  const engine = await open();
  expect(about(engine)).toEqual([true, undefined]);
  expect(await engine.removeComputer()).toBe("page");
  connection.up = true;
  for (let tries = 0; tries < 100 && engine.state().computerWaits; tries++) await pause();
  expect([about(engine), rows.get(id(40))!.deleted]).toEqual([[false, undefined], true]);
  engine.dispose();
});

test("a note of a chat that was deleted for good goes with it", async () => {
  const { tab, connection } = await devices([]);
  const elsewhere = tab();
  for (const record of recordsOf(aChat(10))) await elsewhere.write(record);
  const values = memoryValues();
  const here = tab(sharedCopy(values, async () => {}));
  await here.heads();
  connection.up = false;
  expect(await here.note!(id(10), () => "note")).toBe(true);
  await elsewhere.remove(id(10));
  await pause();
  connection.up = true;
  await here.heads();
  expect([await values.keysOf("noted/"), (await here.noted!()).size]).toEqual([[], 0]);
});

test("what two tabs changed of a chat holds, though both end before the service has it, and what one stored does not take the other's away", async () => {
  const { tab, records, connection } = await devices([]);
  const elsewhere = tab();
  for (const record of recordsOf(aChat(10))) await elsewhere.write(record);
  const values = memoryValues();
  const copy = sharedCopy(values, () => new Promise((resolve) => setTimeout(resolve, 1)));
  const open = async () => {
    const engine = createChatEngine({ transport: idleService(), storage: tab(copy), account: VAULT, device: memoryValues(), retryDelay: () => 10, onChange: () => {} });
    await Promise.all([engine.load(), engine.verify()]);
    return engine;
  };
  const stored = () => decode<Conversation>(fromUtf8(fromBase64(records.get(id(10))!.ciphertext)));
  const [one, other] = [await open(), await open()];
  connection.up = false;
  // At the same moment, so that each joins what the other notes.
  one.rename(id(10), "Of one");
  other.pin(id(10), true);
  await pause();
  one.rename(id(10), "Of one, again");
  await pause();
  other.setProject(id(10), id(90));
  await pause();
  one.setProject(id(10), id(91));
  await pause();
  expect([one.waits(), other.waits()]).toEqual([true, true]);
  one.dispose();
  other.dispose();
  // A page that is closed sends nothing more.
  await Promise.all([one.saved(), other.saved()]);
  const next = await open();
  // Of the same field the later one.
  expect(next.state().conversations.find((chat) => chat.id === id(10))).toMatchObject({ title: "Of one, again", pinned: true, project: id(91) });
  connection.up = true;
  for (let tries = 0; tries < 100 && next.waits(); tries++) await pause();
  expect(stored()).toMatchObject({ title: "Of one, again", pinned: true, project: id(91) });
  expect(await values.keysOf("noted/")).toEqual([]);
  next.dispose();

  // One tab ends with its note while the other goes on and has its own stored.
  const [ends, goesOn] = [await open(), await open()];
  connection.up = false;
  ends.rename(id(10), "Of the one that ended");
  await pause();
  ends.dispose();
  await ends.saved();
  goesOn.pin(id(10), false);
  await pause();
  connection.up = true;
  for (let tries = 0; tries < 100 && goesOn.waits(); tries++) await pause();
  expect(stored().pinned).toBe(undefined);
  goesOn.dispose();
  const last = await open();
  for (let tries = 0; tries < 100 && last.waits(); tries++) await pause();
  expect([stored().title, stored().pinned, await values.keysOf("noted/")]).toEqual(["Of the one that ended", undefined, []]);
  last.dispose();
});

/** A chat on a device whose tabs share a copy, each with an engine of its own that can be cut off alone. */
async function sharedChat(about: Partial<Conversation> | "no chat" = {}) {
  const { tab, records } = await devices([]);
  const elsewhere = tab();
  if (about !== "no chat") for (const record of recordsOf(aChat(10, about))) await elsewhere.write(record);
  const copy = sharedCopy(memoryValues(), async () => {});
  const open = async (start = { up: true }) => {
    const storage = tab(copy);
    const own: { up: boolean; send?: (write: () => Promise<void>) => Promise<void> } = start;
    const engine = createChatEngine({
      transport: idleService(), account: VAULT, device: memoryValues(), retryDelay: () => 10, onChange: () => {},
      storage: {
        ...storage, write: async (record) => { if (!own.up) throw new Unanswered(); await (own.send ?? ((write) => write()))(() => storage.write(record)); },
        heads: async (here) => { if (!own.up && !here) throw new Unanswered(); return storage.heads(here); },
        changes: async () => { if (!own.up) throw new Unanswered(); return storage.changes!(); },
      },
    });
    await Promise.all([engine.load(), engine.verify()]);
    const chat = () => engine.state().conversations.find((one) => one.id === id(10))!;
    return { engine, own, chat };
  };
  const stored = () => decode<Conversation>(fromUtf8(fromBase64(records.get(id(10))!.ciphertext)));
  const settingsData = () => fromUtf8(fromBase64(records.get(VAULT)!.ciphertext));
  const settings = () => decode<ChatSettings>(settingsData());
  /** As another device does. */
  const forgetElsewhere = (memory: string) => settingsElsewhere({
    memories: settings().memories?.filter(({ id }) => id !== memory), forgotten: { ...settings().forgotten, [memory]: Date.now() },
  });
  const settingsElsewhere = async (change: Partial<ChatSettings>, data?: string) => {
    const revision = records.get(VAULT)?.revision ?? 0;
    await elsewhere.write({ chat: VAULT, id: VAULT, revision: revision + 1, data: data ?? encode({ instructions: "", ...revision && settings(), ...change }) });
  };
  /** Another device uses the chat. */
  const elsewhereChange = async (change: Partial<Conversation>) => {
    await elsewhere.write({ chat: id(10), id: id(10), revision: records.get(id(10))!.revision + 1, data: encode({ ...stored(), ...change }) });
  };
  return { open, stored, copy, elsewhereChange, settings, settingsData, settingsElsewhere, forgetElsewhere };
}

test("of two names from two tabs the newer one holds, whichever tab reaches the service first", async () => {
  for (const newerFirst of [true, false]) {
    const { open, stored, copy } = await sharedChat();
    const one = await open();
    one.own.up = false;
    one.engine.rename(id(10), "Older");
    await pause();
    // It takes over what waits, before the other one is renamed again.
    const other = await open();
    other.own.up = false;
    expect(other.chat().title).toBe("Older");
    await pause();
    one.engine.rename(id(10), "Newer");
    await pause();
    const [first, second] = newerFirst ? [one, other] : [other, one];
    first.own.up = true;
    for (let tries = 0; tries < 100 && first.engine.waits(); tries++) await pause();
    second.own.up = true;
    for (let tries = 0; tries < 100 && second.engine.waits(); tries++) await pause();
    await pause();
    expect([newerFirst, stored().title, one.chat().title, other.chat().title, await copy.keysOf("noted/")]).toEqual([newerFirst, "Newer", "Newer", "Newer", []]);
    one.engine.dispose();
    other.engine.dispose();
  }
});

test("a note never takes back when a chat was last used, nor when it is to be deleted", async () => {
  const DAY = 24 * 60 * 60_000;
  const { open, stored, copy, elsewhereChange } = await sharedChat({ createdAt: Date.now() - 60 * DAY, updatedAt: Date.now() - 60 * DAY });
  const here = await open();
  here.own.up = false;
  // What is sent without a connection moves the time here.
  here.engine.select(id(10));
  await pause();
  here.engine.send({ text: "Never arrives" }, "m");
  here.engine.pin(id(10), true);
  await pause();
  here.engine.dispose();
  const noted = decode<object>(fromUtf8(fromBase64((await copy.entriesOf("noted/"))[0]![1])));
  expect(Object.keys(noted)).toEqual(["pinned"]);

  const used = Date.now() + 40 * DAY;
  await elsewhereChange({ updatedAt: used });
  const again = await open();
  for (let tries = 0; tries < 100 && again.engine.waits(); tries++) await pause();
  expect([stored().pinned, stored().updatedAt, again.chat().updatedAt]).toEqual([true, used, used]);
  await again.engine.setAutoDelete(30);
  await pause();
  expect(again.chat().deleteAt).toBe(deleteDate({ updatedAt: used }, 30, Date.now())!);
  again.engine.dispose();
});

test("a pin leaves the mark of a reply that another device just started in the open chat", async () => {
  const { open, stored, copy, elsewhereChange } = await sharedChat();
  const here = await open();
  here.engine.select(id(10));
  await pause();
  expect(here.chat().body).toBe(undefined);
  here.own.up = false;
  here.engine.pin(id(10), true);
  await elsewhereChange({ unfinished: true } as Partial<Conversation>);
  here.own.up = true;
  for (let tries = 0; tries < 100 && here.engine.waits(); tries++) await pause();
  await pause();
  const { pinned, unfinished } = stored() as Conversation & { unfinished?: boolean };
  expect([pinned, unfinished, await copy.keysOf("noted/")]).toEqual([true, true, []]);
  here.engine.dispose();
});

test("the computer turned on without a connection is kept, also when another device turned on web search", async () => {
  const { open, stored, copy, elsewhereChange } = await sharedChat();
  const here = await open();
  here.own.up = false;
  here.engine.select(id(10));
  here.engine.setComputer(true);
  await pause();
  here.engine.dispose();
  await elsewhereChange({ search: true });
  const again = await open();
  for (let tries = 0; tries < 100 && again.engine.waits(); tries++) await pause();
  await pause();
  expect([stored().computer, stored().search, again.chat().computer, again.chat().search, await copy.keysOf("noted/")]).toEqual([true, undefined, true, undefined, []]);
  again.engine.dispose();
});

test("the note of a newer version is left as it is", async () => {
  const { open, copy } = await sharedChat();
  const first = await open();
  first.own.up = false;
  first.engine.pin(id(10), true);
  await pause();
  first.engine.dispose();
  const [[key]] = await copy.entriesOf("noted/") as [[string, string]];
  const newer = toBase64(utf8(JSON.stringify({ version: 99, value: { other: 1 } })));
  await copy.setItem(key, newer);
  const next = await open();
  next.engine.rename(id(10), "Mine");
  await next.engine.saved();
  await pause();
  expect([await copy.getItem(key), next.chat().title]).toEqual([newer, "Mine"]);
  next.engine.dispose();
});

const memory = (text: string): Memory => ({ id: text, text, createdAt: 1 });
const memoriesOf = ({ memories = [] }: ChatSettings) => memories.map(({ text }) => text);
/** What waits in this tab has reached the service. */
const arrived = async ({ engine }: { engine: ReturnType<typeof createChatEngine> }) => {
  for (let tries = 0; tries < 100 && engine.waits(); tries++) await pause();
  await engine.saved();
};

test("instructions and memories hold when the app ends before the service has them, also the first ones ever", async () => {
  const { open, copy, settings, settingsElsewhere } = await sharedChat();
  const first = await open();
  first.own.up = false;
  first.engine.setInstructions("Be brief.");
  first.engine.setMemory({ remember: true, memories: [memory("a"), memory("b")] });
  await pause();
  expect([first.engine.waits(), first.engine.state().history.unsaved]).toEqual([true, undefined]);
  first.engine.dispose();
  const second = await open();
  expect(second.engine.state().settings).toEqual({ instructions: "Be brief.", remember: true, memories: [memory("a"), memory("b")] });
  await arrived(second);
  expect([settings(), await copy.keysOf("noted/")]).toEqual([{ instructions: "Be brief.", remember: true, memories: [memory("a"), memory("b")] }, []]);

  // What is taken away stays away too, and what another device added meanwhile stays.
  second.own.up = false;
  second.engine.setMemory({ remember: undefined, memories: [memory("b")] });
  await pause();
  second.engine.dispose();
  await settingsElsewhere({ memories: [memory("a"), memory("b"), memory("c")] });
  const third = await open();
  await arrived(third);
  expect([memoriesOf(settings()), memoriesOf(third.engine.state().settings), settings().remember, settings().instructions]).toEqual([["b", "c"], ["b", "c"], undefined, "Be brief."]);
  third.engine.dispose();
});

test("a memory that another device deleted does not come back from a note of when it was new", async () => {
  for (const reload of [true, false]) {
    const { open, copy, settings, settingsElsewhere, forgetElsewhere } = await sharedChat();
    await settingsElsewhere({ memories: [memory("old")] });
    const first = await open();
    // It arrives, and this device is not told.
    first.own.send = async (write) => { await write(); first.own.up = false; throw new Unanswered(); };
    first.engine.setMemory({ memories: [memory("old"), memory("new")] });
    for (let tries = 0; tries < 100 && memoriesOf(settings()).length < 2; tries++) await new Promise((resolve) => setTimeout(resolve));
    await pause();
    if (reload) first.engine.dispose();
    await forgetElsewhere("new");
    const next = reload ? await open() : first;
    next.own.send = undefined;
    next.own.up = true;
    await arrived(next);
    await pause();
    expect([reload, memoriesOf(settings()), memoriesOf(next.engine.state().settings), await copy.keysOf("noted/")]).toEqual([reload, ["old"], ["old"], []]);
    next.engine.dispose();
  }
});

test("of the settings changed in two tabs each memory counts by itself, and of the instructions the later ones", async () => {
  const { open, copy, settings, settingsElsewhere } = await sharedChat();
  await settingsElsewhere({ memories: [memory("a"), memory("b")] });
  const [one, other] = [await open(), await open()];
  for (const { own } of [one, other]) own.up = false;
  one.engine.setInstructions("Older.");
  one.engine.setMemory({ memories: [memory("b"), memory("one")] });
  await pause();
  other.engine.setMemory({ memories: [memory("a"), memory("b"), memory("other")] });
  other.engine.setInstructions("Newer.");
  await pause();
  one.own.up = true;
  await arrived(one);
  other.own.up = true;
  await arrived(other);
  await pause();
  expect([memoriesOf(settings()).sort(), settings().instructions, one.engine.state().settings.instructions, await copy.keysOf("noted/")]).toEqual([["b", "one", "other"], "Newer.", "Newer.", []]);
  one.engine.dispose();
  other.engine.dispose();
});

test("a deleted memory does not come back when the request that added it is sent twice", async () => {
  const { open, settings, settingsElsewhere, forgetElsewhere } = await sharedChat();
  await settingsElsewhere({ memories: [memory("old")] });
  const { engine, own } = await open();
  own.send = async (write) => {
    own.send = undefined;
    await write();
    await forgetElsewhere("new");
    // The answer was lost, so the same is sent once more.
    await write();
  };
  engine.setMemory({ memories: [memory("old"), memory("new")] });
  await arrived({ engine });
  expect([memoriesOf(settings()), memoriesOf(engine.state().settings)]).toEqual([["old"], ["old"]]);
  engine.dispose();
});

test("a memory that a second tab deletes while the first one still sends it stays deleted", async () => {
  const { open, copy, settings, settingsElsewhere } = await sharedChat();
  await settingsElsewhere({ memories: [memory("old")] });
  const one = await open();
  let go = () => {};
  const held = new Promise<void>((resolve) => { go = resolve; });
  one.own.send = async (write) => { await held; await write(); };
  one.engine.setMemory({ memories: [memory("old"), memory("new")] });
  await pause();
  const other = await open();
  expect(memoriesOf(other.engine.state().settings)).toEqual(["old", "new"]);
  other.engine.setMemory({ memories: [memory("old")] });
  await arrived(other);
  go();
  await arrived(one);
  await pause();
  expect([settings(), one.engine.state().settings, other.engine.state().settings].map(memoriesOf)).toEqual([["old"], ["old"], ["old"]]);
  expect(await copy.keysOf("noted/")).toEqual([]);
  for (const { engine } of [one, other]) engine.dispose();
});

test("a memory that an older version sends again after its deletion does not count, and goes with the next change", async () => {
  const { open, settings, settingsElsewhere } = await sharedChat();
  await settingsElsewhere({ memories: [memory("a"), memory("b")] });
  const { engine } = await open();
  engine.setMemory({ memories: [memory("b")] });
  await arrived({ engine });
  await settingsElsewhere({ memories: [memory("a"), memory("b"), memory("c")] });
  for (let tries = 0; tries < 100 && memoriesOf(engine.state().settings).length < 2; tries++) await pause();
  expect(memoriesOf(engine.state().settings)).toEqual(["b", "c"]);
  engine.setInstructions("Be brief.");
  await arrived({ engine });
  expect(memoriesOf(settings())).toEqual(["b", "c"]);
  engine.dispose();
});

test("a memory deleted while the clock was years behind stays deleted", async () => {
  const { open, settings, settingsElsewhere } = await sharedChat();
  await settingsElsewhere({ memories: [memory("a"), memory("b")] });
  const { engine, own } = await open();
  own.up = false;
  const { now } = Date;
  Date.now = () => 1;
  engine.setMemory({ memories: [memory("b")] });
  Date.now = now;
  await pause();
  expect(memoriesOf(engine.state().settings)).toEqual(["b"]);
  own.up = true;
  await arrived({ engine });
  expect([memoriesOf(settings()), Object.keys(settings().forgotten ?? {})]).toEqual([["b"], ["a"]]);
  engine.dispose();
});

test("the settings of an account without a chat are shown before the service is heard", async () => {
  const { open, copy } = await sharedChat("no chat");
  const first = await open();
  first.own.up = false;
  first.engine.setInstructions("Be brief.");
  await pause();
  first.engine.dispose();
  expect(await copy.keysOf("noted/")).toHaveLength(1);
  const next = await open({ up: false });
  expect([next.engine.state().settings.instructions, next.engine.state().history.state]).toEqual(["Be brief.", "ready"]);
  next.engine.dispose();
});

test("instructions are not written before the stored ones were read, nor over those of a newer version", async () => {
  const { open, copy, settings, settingsData, settingsElsewhere } = await sharedChat("no chat");
  await settingsElsewhere({ instructions: "The old ones." });
  const { engine, own } = await open({ up: false });
  expect(engine.state().history.state).toBe("failed");
  engine.setInstructions("");
  own.up = true;
  await engine.load();
  await engine.saved();
  expect([engine.state().settings.instructions, settings().instructions, await copy.keysOf("noted/")]).toEqual(["The old ones.", "The old ones.", []]);
  engine.dispose();

  const newer = JSON.stringify({ version: 99, value: { other: 1 } });
  await settingsElsewhere({}, newer);
  // This device still has the old ones, and hears of the new ones.
  const next = await open();
  for (let tries = 0; tries < 100 && !next.engine.state().history.settingsUnreadable; tries++) await pause();
  expect(next.engine.state().history).toEqual({ state: "ready", settingsUnreadable: true, unreadable: 0 });
  next.engine.setInstructions("Mine.");
  await next.engine.saved();
  await pause();
  expect(settingsData()).toBe(newer);
  next.engine.dispose();
});

test("what is done to all chats is done to those that only the service has, or not at all, and is not called done before the service did it", async () => {
  /** More than are asked for at once. */
  const mine = [10, 20, 30, 40, 50, 60];
  for (const task of ["binAll", "removeAll", "emptyBin"] as const) {
    const { tab, rows, connection } = await devices([]);
    const elsewhere = tab();
    const add = async (chat: number) => {
      for (const record of recordsOf(aChat(chat))) await elsewhere.write(record);
      if (task === "emptyBin") await elsewhere.bin(id(chat));
      await pause();
    };
    for (const chat of mine) await add(chat);
    const copy = sharedCopy(memoryValues(), async () => {});
    const store = createChatStore({ account: VAULT, storage: tab(copy), device: memoryValues(), transport: idleService(), online: () => true });
    await store.loaded;
    await pause();
    store.unsent.writeDraft((draft) => ({ ...draft, text: "Not sent" }));
    const listed = () => store.engine.state().conversations.filter(({ title }) => title).map((chat) => [chat.id, Boolean(chat.binnedUntil)]);
    const undone = () => [...rows.values()].filter((row) => row.id !== VAULT && !(task === "binAll" ? row.binned_until : row.deleted)).length;

    connection.up = false;
    await add(70);
    const before = listed();
    expect([task, before.length, await store[task](), listed(), undone(), await deletionsWaiting(copy), store.unsent.draft().text])
      .toEqual([task, 6, "unasked", before, 7, 0, "Not sent"]);

    // It breaks once the service has done some of it.
    connection.up = true;
    connection.answer = (method) => { if (method !== "GET") connection.up = false; };
    expect([await store[task](), undone() > 0]).toEqual(["left", true]);
    connection.answer = undefined;
    connection.up = true;
    expect([await store[task](), undone()]).toEqual(["done", 0]);
    expect(store.unsent.draft().text).toBe(task === "emptyBin" ? "Not sent" : "");
    store.engine.dispose();
  }
});
