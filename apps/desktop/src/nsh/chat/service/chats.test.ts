// The device's copy of the chats: what is asked of the service, and when.
import { expect, test } from "nsh/test";
import { type KeyValues, memoryValues, type SharedValues } from "../engine/storage";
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
  // After a lost answer the old copy is still there, and the next read begins with it.
  asked.length = 0;
  for (let time = 0; time < 2; time++) await chats.heads();
  expect(asked).toEqual([from(10), from(0), from(4, "&whole=true"), from(10)]);
});

/** One copy for several tabs, as a browser keeps it: steps take turns, and each takes a moment. */
function sharedCopy(values: KeyValues, moment: () => Promise<void>): SharedValues {
  let last: Promise<unknown> = Promise.resolve();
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
    together: (work) => inTurn(() => work(values)),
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
    removeItem: (key) => before().then(() => copy.removeItem(key)), keys: () => before().then(copy.keys), together: (work) => before().then(() => copy.together(work)),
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
  const binning = one.bin(id(0));
  await other.restore(id(0));
  arrive();
  await binning;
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
  const told = await tabs.one.changes!();
  expect(told.map(({ chat, head }) => [chat, Boolean(head)]).sort()).toEqual([[id(0), true], [id(10), true]]);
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
