// The device's copy of the chats: what is asked of the service, and when.
import { mount, signal } from "nsh";
import { expect, test } from "nsh/test";
import { type ChatStorage, inTurns, type ManyValues, memoryStorage, memoryValues, roomy, type SharedValues, staged, unshared } from "../engine/storage";
import { createChatEngine } from "../engine/engine";
import { fakeService, idleService } from "../engine/fake-service";
import { deleteDate } from "../engine/auto-delete";
import { decode, encode, recordsOf } from "../engine/stored";
import { activePath, textOf } from "../engine/tree";
import { chatModels } from "../engine/wire";
import { ChatError, type ChatSettings, type Conversation, type Memory, type MessagePart } from "../engine/types";
import en from "../locales/en.json" with { type: "json" };
import { createChatStore } from "../store";
import { createUnsent } from "../unsent";
import { SAYS } from "../way-back";
import { type Bytes, fromBase64, fromUtf8, randomBytes, toBase64, utf8 } from "./bytes";
import { carryNote, deletionsWaiting, vaultChats } from "./chats";
import { openZip } from "../documents/zip";
import { readOldPackage } from "../engine/import-redpill";
import { history, packageOf, plainChat, said } from "../engine/old-chats-fixture";
import { type AccountKey, holdKey, idFrom, newAccountKey, wrapChatKey } from "./keys";
import { modelService, type Stored, wired } from "./model-service";
import { createService, type VaultService } from "./service";
import { sumOf } from "./sum";
import { type ServicePlatform, Unanswered } from "./channel";
import { offered } from "../engine/trial";

// Each of them still works for when it is offered again.
for (const way of Object.keys(offered) as (keyof typeof offered)[]) offered[way] = true;

const VAULT = "01941a00-0000-7000-8000-000000000001";
const id = (n: number) => `01941a00-0000-7000-8000-${String(n).padStart(12, "0")}`;
/** Encrypts nothing: only the requests count here. */
const same = async (_key: Uint8Array, _place: unknown, content: Uint8Array) => content as Bytes;

/** A service with so many chats of one message each, which gives 5 changes a page. */
async function vaultWith(count: number, copy = memoryValues()) {
  const key = await holdKey(newAccountKey(), { vault: VAULT, version: 1 });
  const model = modelService(5);
  for (let n = 0; n < count; n++) {
    const chat = id(n * 2);
    model.rows.set(chat, { id: chat, seq: model.next(), deleted: false, wrapped_key: await wrapChatKey(key, chat, randomBytes(32)), key_version: 1 });
    for (const [record, data] of [[id(n * 2 + 1), `text ${n}`], [chat, `head ${n}`]] as const) model.say({ id: record, chat_id: chat, revision: 1, ciphertext: toBase64(utf8(data)) });
  }
  const asked: string[] = [];
  let left = -1;
  const service: VaultService = {
    send: () => Promise.reject(new Error("Nothing is sent here.")),
    open: () => Promise.reject(new Error("Nothing is sent here.")),
    async ask<T>({ path }: { path: string }) {
      asked.push(path);
      if (left-- === 0) throw new Unanswered();
      return JSON.parse(JSON.stringify((await model.act("GET", path))[1])) as T;
    },
  };
  const chats = vaultChats({ service, key, cipher: { sealRecord: same, openRecord: same, sealBlob: same, openBlob: same }, copy });
  /** The answer after so many more is lost. */
  return { chats, asked, lose: (after: number) => { left = after; } };
}

test("many chats are read with the pages of all changes, not with a request for each", async () => {
  const { chats, asked } = await vaultWith(10);
  const ids = (await chats.heads()).map(({ chat }) => chat);
  expect([ids.length, asked.length]).toEqual([10, 4]);
  const records = await chats.records(ids);
  expect(records.filter(({ data }) => data.startsWith("text")).length).toBe(10);
  expect(asked[4]).toBe("/v1/changes?after=30&summaries=true");
  expect(asked.slice(5).every((path) => !path.includes("chat=") && !path.includes("summaries"))).toBe(true);
  // And once what each of them is to have.
  expect([asked.length, asked.at(-1)]).toEqual([12, "/v1/inventory"]);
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
  expect((await chats.heads()).filter(({ waits }) => !waits).map(({ chat }) => chat)).toEqual([id(0), id(2)]);
});

test("a record that does not open, here or at the service, keeps no other chat from being read", async () => {
  const copy = memoryValues();
  const { chats } = await vaultWith(3, copy);
  await chats.sync!();
  // Newer than what the service answers here, so reading it again does not help.
  await copy.setItem(`chat/${id(2)}`, JSON.stringify({ seq: 99, key_version: 1, wrapped_key: toBase64(Uint8Array.of(2)) }));
  const read = await chats.records([id(0), id(2), id(4)]);
  expect(read.map(({ data }) => data).sort()).toEqual(["", "", "head 0", "head 2", "text 0", "text 2"]);
});

test("a damaged revision or cursor hides no message and no chat: they are read from the service again", async () => {
  for (const damaged of ["x", "", "1", "0 AAAA", "-1 AAAA", "1.5 AAAA", "99 ?"]) {
    const copy = memoryValues();
    const { chats } = await vaultWith(2, copy);
    await chats.sync!("all");
    await copy.setItem(`record/${id(0)}/${id(1)}`, damaged);
    expect([damaged, (await chats.records([id(0)])).map(({ data }) => data).sort(), await copy.getItem(`record/${id(0)}/${id(1)}`)]).toEqual([damaged, ["head 0", "text 0"], `1 ${toBase64(utf8("text 0"))}`]);
  }
  for (const key of [`cursor/${id(0)}`, "cursor/", "cursor/all"]) {
    const copy = memoryValues();
    const { chats, asked } = await vaultWith(2, copy);
    await chats.heads();
    await chats.records([id(0)]);
    await copy.setItem(key, "x");
    expect([key, (await chats.records([id(0)])).length, (await chats.heads()).length, asked.length < 12]).toEqual([key, 2, 2, true]);
  }
});

test("a read that broke off is not taken for all there is, and goes on from there", async () => {
  const copy = memoryValues();
  const { chats, asked, lose } = await vaultWith(3, copy);
  // The second page of the list is lost, and then that of all chats.
  lose(1);
  expect((await chats.heads()).length).toBe(2);
  lose(2); // Check the list first, then lose the second page of all chats.
  const some = await chats.records([id(0), id(4)]);
  // Both heads came with the list, but only the first message arrived.
  expect(some.map(({ id }) => id).sort()).toEqual([id(0), id(1), id(4)]);
  expect([[...some.partial!], some.failure instanceof Unanswered]).toEqual([[id(0), id(4)], true]);
  const all = await chats.records([id(0), id(4)]);
  expect([all.length, all.partial!.size, all.failure]).toEqual([4, 0, undefined]);
  expect((await chats.heads()).length).toBe(3);
  expect(asked.length < 12).toBe(true);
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
    [200, { cursor: 5, more: false, chats: [], records: [], sum: sumOf([]) }],
    [410, { error: { kind: "resync", message: "Too old." } }],
    [200, { cursor: 3, more: true, chats: [], records: [] }],
    [200, { cursor: 6, more: true, chats: [], records: [] }],
    [200, { cursor: 8, more: false, chats: [], records: [], sum: sumOf([]) }],
    [200, { cursor: 9, more: true, chats: [], records: [] }],
    [200, { cursor: 10, more: false, chats: [], records: [], sum: sumOf([]) }],
    [410, { error: { kind: "resync", message: "Too old." } }],
    [200, { cursor: 4, more: true, chats: [], records: [] }],
    undefined,
    [200, { cursor: 11, more: false, chats: [], records: [], sum: sumOf([]) }],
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
    expect([...await opening]).toEqual([]);
    expect((await values.keys()).filter((name) => !name.startsWith("cursor/"))).toEqual([]);
  }
});

test("a late answer to one tab does not undo what another tab did since", async () => {
  let isBack = false;
  let arrive = () => {};
  const late = new Promise<void>((resolve) => { arrive = resolve; });
  const { one, other, values, wrapped } = await twoTabs({ "cursor/": "1" }, async (request) => {
    if (request.startsWith("GET")) return { cursor: 1, more: false, chats: [], records: [], sum: sumOf([[id(0), `${isBack ? 7 : 1} 1`]]) };
    if (request.startsWith("DELETE")) isBack = true;
    if (request.startsWith("DELETE")) return { id: id(0), before: 6, seq: 7, deleted: false, ...wrapped };
    if (!request.endsWith("/bin")) return undefined;
    await late;
    return { id: id(0), before: 1, seq: 6, deleted: false, ...wrapped, binned_until: "2027-01-30T00:00:00Z" };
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

/** A service with chats that other devices change too, and devices of the same account whose connection can go. */
async function devices(chats: number[], page?: number) {
  const key = await holdKey(newAccountKey(), { vault: VAULT, version: 1 });
  const model = modelService(page);
  const { rows, blobs } = model;
  const records = model.records as Map<string, Required<Stored>>;
  const say = (chat: number, n: number, data: string) => model.say({ id: id(n), chat_id: id(chat), revision: 1, ciphertext: toBase64(utf8(data)) });
  for (const chat of chats) {
    rows.set(id(chat), { id: id(chat), seq: model.next(), deleted: false, wrapped_key: await wrapChatKey(key, id(chat), randomBytes(32)), key_version: 1 });
    say(chat, chat, "head");
    say(chat, chat + 1, "text");
  }
  /** What is not only read, but for dates and blobs. */
  const asked: string[] = [];
  const connection: { up: boolean; /** Nothing arrives, and nobody is told so. */ hangs?: boolean; answer?: (method: string, path: string) => Promise<void> | void } = { up: true };
  /** With no copy given, a device of its own, which is always online. */
  const tab = (copy?: SharedValues) => {
    const service = wired(async (method, path, body) => {
      if (copy && !connection.up) throw new Unanswered();
      if (copy && connection.hangs) return new Promise(() => {});
      if (method !== "GET" && !path.endsWith("/delete-at")) asked.push(`${method} ${path.split("?")[0]}`);
      if (path.includes("&wait=")) await new Promise((resolve) => setTimeout(resolve, 5));
      const answer = await model.act(method, path, body);
      if (copy) await connection.answer?.(method, path);
      return answer;
    });
    return vaultChats({ service, key, cipher: { sealRecord: same, openRecord: same, sealBlob: same, openBlob: same }, copy: copy ?? memoryValues() });
  };
  return { tab, rows, records, blobs, asked, connection, model };
}
/** As if the user were asked right now. */
const remove = async (chats: ChatStorage, chat: string, after?: Promise<unknown>) => chats.remove({ chat, state: (await chats.heads(true)).find((one) => one.chat === chat)?.state }, after);
const shown = async (chats: ReturnType<typeof vaultChats>) => (await chats.heads()).filter(({ waits }) => !waits).map(({ chat, binnedUntil }) => `${Number(chat.slice(-12))}${binnedUntil ? " in the bin" : ""}`).sort();
const pause = () => new Promise((resolve) => setTimeout(resolve, 30));
const aChat = (chat: number, about: Partial<Conversation> = {}): Conversation => ({
  id: id(chat), title: `About ${chat}`, createdAt: 1, updatedAt: 1, chosen: {}, ...about,
  messages: [{ role: "user", id: id(chat + 1), parentId: null, createdAt: 1, parts: [{ type: "text", text: "Hello" }] }],
});

test("a chat deleted during the check for what is gone for good can still be brought back", async () => {
  const { tab, connection, model } = await devices([10]);
  const here = tab(unshared(memoryValues()));
  connection.answer = async () => {
    connection.answer = undefined;
    const other = tab();
    await other.heads();
    await remove(other, id(10));
    await other.delivered?.();
  };
  expect(await here.gone?.([id(10), id(20)])).toEqual([id(20)]);
  expect(model.rows.get(id(10))?.deleted).toBe(true);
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
  await remove(first, id(10));
  await first.bin(id(20));
  expect([await shown(first), await deletionsWaiting(copy)]).toEqual([["20 in the bin", "30"], 2]);
  expect((await other.changes!()).changes.map(({ chat, head }) => [chat, Boolean(head?.binnedUntil)])).toEqual([[id(10), false], [id(20), true]]);
  // It stays until the service has done it: the chat may have changed there.
  expect((await values.keysOf(`record/${id(10)}`)).length).toBe(2);

  // The app was closed. Two tabs open, and one of them does it.
  const again = [tab(copy), tab(copy)] as const;
  expect(await shown(again[0])).toEqual(["20 in the bin", "30"]);
  expect(asked).toEqual([]);
  connection.up = true;
  await Promise.all(again.map(async (one) => { await one.heads(); await one.changes!(); }));
  await pause();
  expect([asked.sort(), rows.get(id(10))!.deleted, Boolean(rows.get(id(20))!.binned_until)]).toEqual([[`DELETE /v1/chats/${id(10)}`, `PUT /v1/chats/${id(20)}/bin`], true, true]);
  expect([await shown(again[1]), await deletionsWaiting(copy), (await values.keys()).filter((name) => name.startsWith("waiting/"))]).toEqual([["20 in the bin", "30"], 0, []]);
});

test("what was deleted without a connection is sent while a question for changes still waits", async () => {
  const { tab, asked, connection } = await devices([10]);
  const here = tab(sharedCopy(memoryValues(), async () => {}));
  await here.heads();
  connection.answer = (_, path) => path.startsWith("/v1/changes") ? new Promise(() => {}) : undefined;
  void here.changes!();
  await pause();
  connection.up = false;
  await remove(here, id(10));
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
  await expect(remove(here, id(20))).rejects.toThrow();
  connection.up = true;
  await here.changes!();
  await pause();
  // The one stays in the list, and the other was still meant.
  expect([Boolean(rows.get(id(10))!.binned_until), rows.get(id(20))!.deleted, await shown(here)]).toEqual([false, true, ["10", "30 in the bin"]]);
});

test("the last thing a person did to a chat here is done, whether the answer to the one before came, is late or is lost", async () => {
  const presses = ["bin", "restore", "remove"] as const;
  const wrong: unknown[] = [];
  const press = (one: ChatStorage, what: (typeof presses)[number], chat: string) => (what === "remove" ? remove(one, chat) : one[what](chat)).catch(() => {});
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
    // Of one whose answer was lost nobody can tell that nothing else came in between: the chat is back, and the person is asked again.
    const isUnsure = answer === "lost" && binned === (first === "restore");
    const last = first !== "remove" && second === "remove" && isUnsure ? first : first === "remove" ? first : second;
    const found = [rows.get(id(10))!.deleted, Boolean(rows.get(id(10))!.binned_until), await shown(here)];
    const wanted = [last === "remove", last === "bin", last === "remove" ? ["20"] : last === "bin" ? ["10 in the bin", "20"] : ["10", "20"]];
    if (JSON.stringify(found) !== JSON.stringify(wanted)) wrong.push({ binned, first, second, answer, found, asked });
  })))));
  expect(wrong).toEqual([]);
});

test("what a person deleted without a connection is back when another device wrote in it, or took it out of the bin, since, and goes otherwise", async () => {
  const { tab, rows, connection } = await devices([10, 20, 30]);
  const elsewhere = tab();
  await elsewhere.heads();
  await elsewhere.bin(id(20));
  await pause();
  const here = tab(sharedCopy(memoryValues(), async () => {}));
  await here.heads();
  connection.up = false;
  for (const chat of [10, 20, 30]) await remove(here, id(chat));
  await elsewhere.write({ chat: id(10), id: id(10), revision: 2, data: "newer" });
  await elsewhere.restore(id(20));
  connection.up = true;
  await here.changes!();
  await pause();
  expect([[10, 20, 30].map((chat) => rows.get(id(chat))!.deleted), await shown(here)]).toEqual([[false, false, true], ["10", "20"]]);
});

test("a deletion waits for what is being written to the chat, and one that the service refuses keeps no other from going", async () => {
  const { tab, rows, asked, connection } = await devices([10, 20, 30]);
  const here = tab(sharedCopy(memoryValues(), async () => {}));
  await here.heads();
  const writing = here.write({ chat: id(10), id: id(10), revision: 2, data: "renamed" });
  await remove(here, id(10), writing);
  await pause();
  expect([asked.map((one) => one.split(" ")[0]), await shown(here)]).toEqual([["PUT", "DELETE"], ["20", "30"]]);
  connection.answer = (method, path) => { if (path.endsWith(id(20))) throw new ChatError("forbidden", "Broken."); };
  await remove(here, id(20));
  await remove(here, id(30));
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
    if (name !== "delete all") await remove(tab(copy), id(40));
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
    // Of one whose answer was lost nobody can tell that nothing else came in between, so it is back, and the person is asked again.
    ["delete it", lost, true, true, lost ? "restored" : "gone", [lost ? "list" : "deleted", "list", "list"]], ["delete all", lost, true, true, lost ? "restored" : "gone", [lost ? "list" : "deleted", "deleted", "deleted"]],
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
  await expect(remove(here, id(10), Promise.resolve())).rejects.toThrow("The disk is full.");
  full = false;
  await remove(here, id(10));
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
  // A chat that was not opened here yet has nothing to show but its place in the list, and is not taken for an empty one.
  const unopened = await chats.records([id(100)], undefined, true);
  expect([unopened.map((record) => record.id), unopened.partial?.has(id(100))]).toEqual([[id(100)], true]);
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
  await elsewhere.sync!();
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
    await remove(here, id(100));
    await search;
    connection.up = true;
    await here.deliver!();
    await here.delivered!();
    await here.sync!();
    return (await copy.keys()).filter((key) => key.includes(id(100)));
  }));
  expect(left).toEqual(left.map(() => []));
});

test("in an app, a chat deleted for good right after it went into the bin is deleted, whenever the answer to the bin comes", async () => {
  const deleted = await Promise.all(Array.from({ length: 12 }, async (_, moment) => {
    const { tab, rows } = await devices([10, 20]);
    const here = tab(unshared(files()));
    await here.heads();
    await here.bin(id(10));
    await new Promise((resolve) => setTimeout(resolve, moment));
    await remove(here, id(10));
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
  await tab().write({ chat: id(50), id: id(50), revision: 1, data: encode({ kind: "computer", pending: [id(51)] }) });
  const third = await open();
  for (let tries = 0; tries < 100 && !third.state().computer; tries++) await pause();
  expect([await third.removeComputer(), about(third), rows.get(id(50))!.deleted]).toEqual([undefined, [false, undefined], true]);
  third.dispose();
});

test("a file goes out for its run, and never without the key of the computer", async () => {
  const { tab, asked } = await devices([]);
  const storage = tab();
  const file = { id: id(41), data: utf8("month,amount") };
  const { signal } = new AbortController();
  const send = () => storage.sendRunFile!(id(7), id(40), file, signal).catch(({ kind }: ChatError) => kind);
  expect([await send(), asked]).toEqual(["notFound", []]);
  await storage.write({ chat: id(40), id: id(40), revision: 1, data: encode({ kind: "computer" }) });
  asked.length = 0;
  await send();
  expect(asked.map((line) => line.split(" ").slice(0, 2))).toEqual([["PUT", `/v1/runs/${id(7)}/files/${id(41)}`]]);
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
  await elsewhere.heads();
  await remove(elsewhere, id(10));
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

test("the computer turned off in a chat without a connection is kept, beside what another device changed, and can be turned on again", async () => {
  const { open, stored, copy, elsewhereChange } = await sharedChat();
  const here = await open();
  here.own.up = false;
  here.engine.select(id(10));
  here.engine.setChatComputer(false);
  await pause();
  here.engine.dispose();
  await elsewhereChange({ search: true });
  const again = await open();
  await arrived(again);
  expect([stored().computer, stored().search, again.chat().computer, again.chat().search, await copy.keysOf("noted/")]).toEqual([false, true, false, true, []]);
  again.engine.select(id(10));
  await pause();
  again.engine.setChatComputer(true);
  await arrived(again);
  expect([stored().computer, stored().search, again.chat().computer]).toEqual([undefined, true, undefined]);
  again.engine.dispose();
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

test("settings that wait with a key of their own outlast any number of changes of the account key, and one that does not open is set aside and told", async () => {
  const [old, next, last] = await Promise.all([1, 2, 3].map((version) => holdKey(newAccountKey(), { vault: VAULT, version }))) as [AccountKey, AccountKey, AccountKey];
  const copy = unshared(memoryValues());
  const service = { send: () => Promise.reject(new Unanswered()), open: () => Promise.reject(new Unanswered()), ask: () => Promise.reject(new Unanswered()) } as VaultService;
  const on = (key: AccountKey) => vaultChats({ service, key, cipher: { sealRecord: same, openRecord: same, sealBlob: same, openBlob: same }, copy });
  const note = (key: AccountKey, data: string) => on(key).note!(VAULT, () => data);
  const noted = async (key: AccountKey) => (await on(key).noted!(VAULT)).get(VAULT);
  expect(await note(old, "first")).toBe(true);
  await carryNote(copy, old, next);
  // The app may end before the new key is kept.
  expect([await noted(old), await noted(next)]).toEqual(["first", "first"]);
  // A key that never took its place, as the service could not be asked, pushes nothing out, however often that is tried.
  for (let tries = 0; tries < 6; tries++) await carryNote(copy, next, await holdKey(newAccountKey(), { vault: VAULT, version: 3 }));
  expect(await noted(next)).toBe("first");
  // A wrap that is damaged is no reason to fail.
  const at = `noted/${VAULT}`;
  await copy.setItem(at, `damaged ${await copy.getItem(at)}`);
  await carryNote(copy, next, last);
  expect([await noted(next), await noted(last)]).toEqual(["first", "first"]);

  // One that was noted with the old key after all, as by another tab: nothing takes its place, and the next one is not lost.
  await copy.removeItem(at);
  await note(old, "late");
  expect([await note(last, "second"), await noted(last), await on(last).asideNotes!()]).toEqual([true, "second", 1]);
  await carryNote(copy, old, last);
  expect(await on(last).asideNotes!()).toBe(1);
  // Once there is room for it, it is among the others again.
  await copy.removeItem(at);
  expect([await on(last).asideNotes!(), await noted(last)]).toEqual([0, "late"]);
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

test("the answer to a deletion that comes after the news of it leaves nothing of the chat behind", async () => {
  const { tab, connection } = await devices([10]);
  const copy = sharedCopy(memoryValues(), async () => {});
  const own = tab(copy);
  await own.records([id(10)]);
  connection.answer = async (method) => {
    if (method !== "DELETE") return;
    connection.answer = undefined;
    await own.sync!();
  };
  await remove(own, id(10));
  for (let tries = 0; tries < 100 && connection.answer; tries++) await pause();
  await pause();
  expect([await shown(own), (await copy.keys()).filter((key) => key.includes(id(10)))]).toEqual([[], []]);
});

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
    /** With the question before it. */
    const run = async () => {
      if (task === "binAll") return store.binAll();
      const asked = await store.asked(task === "emptyBin" ? "bin" : "all");
      return asked ? store[task](asked) : "unasked";
    };
    expect([task, before.length, await run(), listed(), undone(), await deletionsWaiting(copy), store.unsent.draft().text])
      .toEqual([task, 6, "unasked", before, 7, 0, "Not sent"]);

    // It breaks once the service has done some of it.
    connection.up = true;
    connection.answer = (method) => { if (method !== "GET") connection.up = false; };
    expect([await run(), undone() > 0]).toEqual(["left", true]);
    connection.answer = undefined;
    connection.up = true;
    expect([await run(), undone()]).toEqual(["done", 0]);
    expect(store.unsent.draft().text).toBe(task === "emptyBin" ? "Not sent" : "");
    store.engine.dispose();
  }
});

test("old chats come into a vault under ids that only its devices can make, once for all of them, and a deleted one stays away", async () => {
  const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const { tab, rows, records, blobs } = await devices([]);
  const file = await packageOf({ chats: ["a", "b"].map((name) => plainChat(name, name.toUpperCase(), { history: history(said("m1", null, "user", "Hi", { files: [{ type: "image", url: PNG }] }), said("m2", "m1", "assistant", "Hello")) })) });
  const old = await readOldPackage(openZip(file, 1e8), { now: 1, missing: () => "", lostBefore: "" });
  if (!old || old === "newer") throw new Error("No package.");
  const open = async () => {
    const engine = createChatEngine({ transport: idleService(), storage: tab(), account: VAULT, device: memoryValues(), retryDelay: () => 10, onChange: () => {} });
    await Promise.all([engine.load(), engine.verify()]);
    return { engine, move: () => engine.moveChats(old, new Set(), new AbortController().signal, () => {}) };
  };
  const [one, other] = await Promise.all([open(), open()]);
  const both = await Promise.all([one.move(), other.move()]);
  expect(both.map(({ whole, leftOut }) => [whole, leftOut])).toEqual([[true, []], [true, []]]);
  expect([rows.size, records.size, blobs.size]).toEqual([3, 9, 2]);
  // The old ids are nowhere but in what is sealed, and nothing made of them alone is an id here.
  const made = [...rows.keys(), ...records.keys(), ...blobs.keys()];
  const guess = new Set(await Promise.all(["RedPill chat a", "m1", "m2"].map((name) => idFrom(new Uint8Array(32), name))));
  expect([made.every((one) => /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(one)), made.some((one) => guess.has(one))]).toEqual([true, false]);

  const gone = one.engine.state().conversations.find(({ title }) => title === "A")?.id;
  if (!gone) throw new Error("Missing imported chat.");
  // Nothing is deleted before this device has heard of the state that the chat is in.
  await pause();
  one.engine.remove(gone);
  await one.engine.saved();
  await pause();
  expect(rows.get(gone)?.deleted).toBe(true);
  const last = await open();
  expect(await last.move()).toEqual({ added: 0, separate: [], preserved: [], same: 1, messages: 0, projects: 0, leftOut: [{ title: "A", why: "deleted" }], folders: [], whole: true });
  for (const { engine } of [one, other, last]) engine.dispose();
});

// --- What was lost once. `no-loss.test.ts` looks for the rest. ---

/** A device with an engine, over a service that has these chats. */
async function withEngine(chats: Conversation[], page?: number) {
  const made = await devices([], page);
  const elsewhere = made.tab();
  for (const one of chats) for (const record of recordsOf(one)) await elsewhere.write(record);
  const values = memoryValues();
  const copy = sharedCopy(values, async () => {});
  const open = async (retryDelay = 5) => {
    const engine = createChatEngine({ transport: idleService(), storage: made.tab(copy), account: VAULT, device: memoryValues(), retryDelay: () => retryDelay, onChange: () => {} });
    await Promise.all([engine.load(), engine.verify()]);
    await pause();
    return { engine, chat: (n: number) => engine.state().conversations.find((one) => one.id === id(n)) };
  };
  return { ...made, elsewhere, values, copy, open };
}
const saying = (chat: number, ...texts: string[]): Conversation => ({
  ...aChat(chat), messages: texts.map((text, at) => ({ role: "user", id: id(chat + 1 + at), parentId: at ? id(chat + at) : null, createdAt: at + 1, parts: [{ type: "text", text }] })),
});
const textsOf = (chat?: Conversation) => chat?.messages.map((message) => message.erased ? "erased" : textOf(message));

test("a file of the copy that is gone takes nothing with it: deleting the message beside it deletes that one, and an export has both", async () => {
  const { open, values, rows, records } = await withEngine([saying(10, "One", "Two"), saying(20, "Other")]);
  const { engine, chat } = await open();
  engine.select(id(10));
  await engine.readAll();
  await values.removeItem(`record/${id(10)}/${id(12)}`);
  await engine.erase(id(11), false);
  await engine.saved();
  await pause();
  expect([rows.get(id(10))!.deleted, textsOf(chat(10)), decode<{ parts: unknown[] }>(fromUtf8(fromBase64(records.get(id(12))!.ciphertext))).parts.length]).toEqual([false, ["erased", "Two"], 1]);
  // The same for what describes a chat.
  await values.removeItem(`record/${id(20)}/${id(20)}`);
  const whole = await engine.readWhole();
  expect([whole.chats.map(({ title }) => title).sort(), whole.partial.size, whole.unread, whole.heard]).toEqual([["About 20", "Two"], 0, [], true]);
  engine.dispose();
});

test("a chat that another device took out of the bin since the question is not deleted with the bin, and is back in the list", async () => {
  const { open, elsewhere, rows } = await withEngine([aChat(10), aChat(20)]);
  for (const chat of [10, 20]) await elsewhere.bin(id(chat));
  await pause();
  const { engine, chat } = await open();
  const asked = await engine.asked("bin");
  await elsewhere.restore(id(20));
  await pause();
  expect(asked.chats.length).toBe(2);
  expect(await engine.emptyBin(asked)).toBe("left");
  await pause();
  expect([10, 20].map((chat) => rows.get(id(chat))!.deleted)).toEqual([true, false]);
  expect([chat(10), chat(20)?.title, chat(20)?.binnedUntil]).toEqual([undefined, "About 20", undefined]);
  engine.dispose();
});

test("two reads that were cut off make no whole chat, and a newer entry in the list without its messages lets nothing be sent", async () => {
  const model = modelService(2);
  const key = await holdKey(newAccountKey(), { vault: VAULT, version: 1 });
  let left = Infinity;
  const tab = (copy: SharedValues, cut: boolean) => vaultChats({
    service: wired(async (...asked) => { if (cut && left-- <= 0) throw new Unanswered(); return model.act(...asked); }),
    key, cipher: { sealRecord: same, openRecord: same, sealBlob: same, openBlob: same }, copy,
  });
  const elsewhere = tab(memoryValues(), false);
  for (const record of recordsOf(saying(10, "One", "Two", "Three", "Four"))) await elsewhere.write(record);
  const here = tab(memoryValues(), true);
  await here.heads();
  for (const what of ["all", id(10)]) {
    left = what === "all" ? 2 : 1; // The first read of all checks the list first.
    await here.sync!(what).catch(() => {});
  }
  left = 0;
  const some = await here.records([id(10)]);
  expect([some.length, some.partial!.has(id(10)), some.failure instanceof Unanswered]).toEqual([5, true, true]);
  left = Infinity;
  expect([(await here.records([id(10)])).length, (await here.records([id(10)])).partial!.size]).toEqual([5, 0]);

  // Another device writes on. This one hears of the chat, and not of the message.
  await elsewhere.write(recordsOf(saying(10, "One", "Two", "Three", "Four", "Five"))[4]!);
  await elsewhere.write({ ...recordsOf({ ...aChat(10), updatedAt: 9 }).at(-1)!, revision: 2 });
  await here.sync!();
  left = 0;
  const engine = createChatEngine({ transport: idleService(), storage: here, account: VAULT, device: memoryValues(), retryDelay: () => 5, onChange: () => {} });
  await Promise.all([engine.load(), engine.verify()]);
  engine.select(id(10));
  await pause();
  const now = () => engine.state().conversations.find((one) => one.id === id(10))!;
  expect([textsOf(now()), Boolean(now().behind), engine.send({ text: "On top" }, "m")]).toEqual([["One", "Two", "Three", "Four"], true, false]);
  left = Infinity;
  await engine.readRest(id(10));
  expect([textsOf(now()), now().behind]).toEqual([["One", "Two", "Three", "Four", "Five"], undefined]);
  engine.dispose();
});

test("a question that is not saved stays and is exported though a newer app wrote beside it, and nobody asks for that again and again", async () => {
  const { open, elsewhere, connection, model } = await withEngine([saying(10, "One")]);
  const { engine, chat } = await open();
  engine.select(id(10));
  await pause();
  model.fill(true);
  // No room, so the question is only here.
  engine.send({ text: "Mine" }, "m");
  await pause();
  model.fill(false);
  await elsewhere.write({ chat: id(10), id: id(15), revision: 1, data: JSON.stringify({ version: 99, value: {} }) });
  await elsewhere.write({ ...recordsOf({ ...aChat(10), updatedAt: 9 }).at(-1)!, revision: 2 });
  for (let tries = 0; tries < 100 && !chat(10)!.behind; tries++) await pause();
  let reads = 0;
  connection.answer = (_, path) => { if (path.includes(`chat=${id(10)}`)) reads += 1; };
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect([chat(10)!.behind, textsOf(chat(10))!.slice(0, 2), reads]).toEqual(["newer", ["One", "Mine"], 0]);
  const whole = await engine.readWhole();
  expect([textsOf(whole.chats[0])!.slice(0, 2), whole.partial.has(id(10)), whole.unread]).toEqual([["One", "Mine"], true, []]);
  engine.dispose();
});

test("chats that were opened one by one are exported whole without a connection, and the one that was not is named", async () => {
  const { open, connection } = await withEngine([saying(10, "One", "Two"), saying(20, "Other"), saying(30, "Unread")]);
  const { engine } = await open();
  for (const chat of [10, 20]) {
    engine.select(id(chat));
    await pause();
  }
  connection.up = false;
  const whole = await engine.readWhole();
  expect([whole.chats.map(textsOf).sort(), whole.partial.size, whole.unread.map(({ title }) => title), whole.heard]).toEqual([[["One", "Two"], ["Other"]], 0, ["About 30"], false]);
  engine.dispose();
});

test("a deletion that waited while the database went back to an older state deletes nothing that was written since under the same revision", async () => {
  const { open, elsewhere, tab, connection, model, rows } = await withEngine([aChat(10)]);
  const back = model.backup();
  const head = (title: string) => ({ ...recordsOf({ ...aChat(10), title }).at(-1)!, revision: 2 });
  await elsewhere.write(head("As it was shown"));
  const before = await model.inventory(rows.get(id(10))!);
  const { engine, chat } = await open();
  const asked = await engine.asked([id(10)]);
  connection.up = false;
  engine.remove(id(10), asked);
  await pause();
  expect(chat(10)).toBe(undefined);

  back();
  await tab().write(head("Something else"));
  // The number that the service gave out before is refused, whoever still has it.
  expect((await model.act("DELETE", `/v1/chats/${id(10)}?state=${before.state}`))[0]).toBe(409);
  connection.up = true;
  for (let tries = 0; tries < 100 && !chat(10); tries++) await pause();
  expect([rows.get(id(10))!.deleted, chat(10)?.title]).toEqual([false, "Something else"]);
  engine.dispose();
});

test("a deletion that waited takes nothing that was written since, though the list entry is the same, and an export says that it waits", async () => {
  const { open, elsewhere, connection, rows, model } = await withEngine([saying(10, "One"), saying(20, "Other")]);
  const { engine, chat } = await open();
  const asked = await Promise.all([10, 20].map((n) => engine.asked([id(n)])));
  connection.up = false;
  for (const [at, n] of [10, 20].entries()) engine.remove(id(n), asked[at]);
  await pause();
  const whole = await engine.readWhole();
  expect([whole.waiting, chat(10), chat(20)]).toEqual([2, undefined, undefined]);
  // Only a message: what describes the chat stays as it was.
  await elsewhere.write(recordsOf(saying(10, "One", "Two"))[1]!);
  connection.up = true;
  for (let tries = 0; tries < 100 && !(chat(10) && rows.get(id(20))!.deleted); tries++) await pause();
  expect([rows.get(id(10))!.deleted, rows.get(id(20))!.deleted, chat(10)?.title, chat(20)]).toEqual([false, true, "About 10", undefined]);
  // And what it deleted can be brought back.
  expect(model.hidden().length).toBe(1);
  engine.dispose();
});

test("what was deleted, erased or replaced is listed and comes back, on any device, and what had to go early is said", async () => {
  const { open, tab, model } = await withEngine([saying(10, "One", "Two"), saying(20, "Other")]);
  const { engine, chat } = await open();
  engine.select(id(10));
  await pause();
  await engine.erase(id(12), false);
  engine.remove(id(20));
  await pause();
  const other = createChatEngine({ transport: idleService(), storage: tab(unshared(memoryValues())), account: VAULT, device: memoryValues(), retryDelay: () => 5, onChange: () => {} });
  await Promise.all([other.load(), other.verify()]);
  const list = async () => (await other.removed()).entries.map(({ title, message }) => `${title}: ${message?.text ?? "all"}`).sort();
  expect(await list()).toEqual(["About 20: all", "One: Two"]);
  for (const entry of (await other.removed()).entries) await other.bringBack(entry);
  for (let tries = 0; tries < 100 && !(chat(20) && textsOf(chat(10))?.[1] === "Two"); tries++) await pause();
  await engine.readAll();
  expect([textsOf(chat(10)), textsOf(chat(20)), chat(20)?.binnedUntil, await list()]).toEqual([["One", "Two"], ["Other"], undefined, []]);
  engine.remove(id(20));
  await pause();
  model.evict(5);
  expect(await other.removed()).toEqual({ entries: [], evicted: true });
  for (const one of [engine, other]) one.dispose();
});

test("a research that was stopped before its report can be brought back, and goes on", async () => {
  const found: MessagePart[] = [{ type: "step", index: 0, title: "When is high tide?", notes: "At noon" }, { type: "step", index: 1, title: "And low tide?" }];
  const chat = saying(10, "One", "Two");
  const { open } = await withEngine([{ ...chat, messages: [...chat.messages, { role: "assistant", id: id(13), parentId: id(12), createdAt: 9, model: "m", status: "stopped", run: { id: id(90), cursor: 0, at: 9, state: "over" }, responses: [], parts: found }] }]);
  const { engine, chat: now } = await open();
  engine.select(id(10));
  await pause();
  await engine.erase(id(13), false);
  const { entries } = await engine.removed();
  expect(entries.map(({ message }) => message?.text)).toEqual(["When is high tide?, And low tide?"]);
  await engine.bringBack(entries[0]!);
  const back = now(10)!.messages.at(-1)!;
  expect([back.parts, back.erased, (await engine.removed()).entries]).toEqual([found, undefined, []]);
  engine.dispose();
});

test("a renamed chat of which the copy lost a file keeps its new name, and one that the copy has in the bin by mistake is exported", async () => {
  const { open, values, connection, records } = await withEngine([saying(10, "One"), saying(20, "Other")]);
  const first = await open();
  connection.up = false;
  first.engine.rename(id(10), "Mine");
  await pause();
  first.engine.dispose();
  await values.removeItem(`chat/${id(10)}`);
  const second = await open();
  second.engine.dispose();
  const row = JSON.parse((await values.getItem(`chat/${id(20)}`))!);
  await values.setItem(`chat/${id(20)}`, JSON.stringify({ ...row, seq: row.seq - 1, binned_until: "2027-01-30T00:00:00Z" }));
  connection.up = true;
  const third = await open();
  const stored = () => decode<Conversation>(fromUtf8(fromBase64(records.get(id(10))!.ciphertext))).title;
  for (let tries = 0; tries < 100 && stored() !== "Mine"; tries++) await pause();
  expect(stored()).toBe("Mine");
  const whole = await third.engine.readWhole();
  expect([whole.chats.map(({ title }) => title).sort(), whole.heard]).toEqual([["About 20", "Mine"], true]);
  third.engine.dispose();
});

test("what a later version stores beside messages is said to be there", async () => {
  const { open, elsewhere } = await withEngine([saying(10, "One")]);
  await elsewhere.write({ chat: id(10), id: id(15), revision: 1, data: encode({ role: "note", id: id(15), parentId: id(11), createdAt: 2, parts: [] }) });
  const { engine, chat } = await open();
  await engine.readAll();
  expect([chat(10)!.behind, textsOf(chat(10)), (await engine.readWhole()).partial.has(id(10))]).toEqual(["newer", ["One"], true]);
  engine.dispose();
});

test("a first read of all chats after a database restore takes the bin from the backup", async () => {
  const { tab, model } = await devices([10, 20]);
  const here = tab();
  const bin = (chat: number) => `/v1/chats/${id(chat)}/bin`;
  await model.act("PUT", bin(10));
  const restore = model.backup();
  await model.act("DELETE", bin(10));
  await model.act("PUT", bin(20));
  expect(await shown(here)).toEqual(["10", "20 in the bin"]);
  restore();
  await here.sync?.("all");
  expect(await shown(here)).toEqual(["10 in the bin", "20"]);
});

test("after a restore of the database an open window shows what there is now, with its number, also where a revision is lower than before", async () => {
  const { open, elsewhere, model, rows } = await withEngine([saying(10, "One")]);
  const back = model.backup();
  await elsewhere.write({ ...recordsOf({ ...aChat(10), title: "Renamed" }).at(-1)!, revision: 2 });
  await pause();
  const { engine, chat } = await open();
  await engine.readAll();
  expect(chat(10)!.title).toBe("Renamed");
  back();
  for (let tries = 0; tries < 100 && chat(10)!.title === "Renamed"; tries++) await pause();
  await engine.readAll();
  expect([chat(10)!.title, chat(10)!.state, textsOf(chat(10))]).toEqual(["About 10", rows.get(id(10))!.seq, ["One"]]);
  engine.dispose();
});

test("whatever a question says can be brought back is listed under what it is, and comes back as it was", async () => {
  const { open, elsewhere, records, rows, blobs } = await withEngine([saying(10, "One", "Two"), saying(20, "Other")]);
  const computer = (size: number) => encode({ kind: "computer", files: { size, savedAt: 9 } });
  await elsewhere.write({ chat: id(40), id: id(40), revision: 1, data: encode({ kind: "project", name: "Garden", instructions: "Metric.", files: [], createdAt: 1 }) });
  await elsewhere.write({ chat: id(50), id: id(50), revision: 1, data: computer(7) });
  await elsewhere.writeBlob(id(50), id(51), "a file");
  const { engine, chat } = await open();
  engine.select(id(10));
  for (let tries = 0; tries < 100 && !(engine.state().computer && engine.state().projects.length && !chat(10)?.body); tries++) await pause();
  const removals: Record<Exclude<keyof typeof SAYS, "vault" | "chats" | "projectFile">, [gone: () => unknown, chat: number, listed: unknown[]]> = {
    message: [async () => engine.erase(engine.askedMessage(id(12)), false), 10, [undefined, "One", "Two"]],
    chat: [async () => engine.remove(id(20), await engine.asked([id(20)])), 20, ["chat", "About 20", undefined]],
    project: [async () => engine.removeProject(id(40), await engine.asked([id(40)])), 40, ["project", "Garden", undefined]],
    computer: [() => engine.removeComputer(), 50, ["computer", undefined, undefined]],
  };
  // What describes a chat is written anew with each of its messages.
  const contentOf = (n: number) => [...records.values()].filter((record) => record.chat_id === id(n) && (record.id !== id(n) || n !== 10)).map(({ id, ciphertext }) => `${id} ${ciphertext}`).sort();
  for (const [what, [remove, n, listed]] of Object.entries(removals) as [keyof typeof removals, typeof removals["chat"]][]) {
    expect([what, SAYS[what][0]]).toEqual([what, "delete.how"]);
    const before = contentOf(n);
    await remove();
    await pause();
    expect(contentOf(n)).not.toEqual(before);
    const { entries } = await engine.removed();
    expect(entries.map(({ kind, title, message }) => [kind, title, message?.text])).toEqual([listed]);
    await engine.bringBack(entries[0]!);
    expect([what, contentOf(n), (await engine.removed()).entries]).toEqual([what, before, []]);
  }
  expect([engine.state().computer?.files?.size, engine.state().projects.map(({ name }) => name), chat(20)?.title, blobs.size]).toEqual([7, ["Garden"], "About 20", 1]);

  // There is one computer: the one that was there meanwhile goes where the other came from.
  await engine.removeComputer();
  await elsewhere.write({ chat: id(60), id: id(60), revision: 1, data: computer(8) });
  for (let tries = 0; tries < 100 && !engine.state().computer; tries++) await pause();
  const [old] = (await engine.removed()).entries;
  await engine.bringBack(old!);
  expect([engine.state().computer?.files?.size, rows.get(id(60))!.deleted, (await engine.removed()).entries.map(({ chat }) => chat)]).toEqual([7, true, [id(60)]]);
  engine.dispose();
});

test("every text that says what is final, or can be brought back, is one of those that were held against what happens", () => {
  const found = Object.entries(en).filter(([, text]) => /for good|bring|brought|undone|final\b|backups?\b|\b7 (more )?days|recently deleted|(come|comes|is) back\b/i.test(text)).map(([key]) => key);
  const held = {
    // The service keeps it for 7 days, or for a shorter time when the storage is full, and then it is in backups: the test before this one, and `removed.rs`.
    kept: ["delete.how", "bin.about", "removed.title", "removed.short", "removed.about", "removed.none", "removed.evicted", "removed.back", "removed.backAlone", "removed.failed", "removed.gone"],
    // The service keeps its bytes, and nothing that it lists names them: "a file that was taken out of a project …".
    file: ["project.fileFinal"],
    // What changed since the question stays: "a deletion that waited takes nothing that was written since".
    refused: ["delete.changed"],
    // A changed source chat or project is offered switched off after a local deletion (move.test.ts).
    import: ["old.deletedBefore", "old.deletedProject", "old.backup"],
    // Nothing brings a link back: `what_was_deleted_erased_or_replaced_comes_back_for_seven_days`.
    links: ["delete.links", "share.ends.one", "share.ends.other", "share.maybe"],
    // `a_deleted_vault_is_final`.
    vault: ["delete.final", "vault.deleteAbout", "vault.askAbout"],
  };
  // The others speak of something else. A new one belongs into one of these lists, once it is known to be true.
  const others = ["signOut.deletions.one", "signOut.deletions.other", "archive.about", "drafts.againAbout", "share.days.7", "erase.temporary", "message.stopsLater", "document.goneAbout", "document.deleteFinal", "document.unverified"];
  expect(found.filter((key) => ![...Object.values(held).flat(), ...others].includes(key))).toEqual([]);
  expect(Object.values(held).flat().filter((key) => !(key in en))).toEqual([]);
  expect(SAYS.vault.map((key) => en[key]).some((text) => /You can bring it back/.test(text))).toBe(false);
});

test("a message arriving between chat sync and the list read cannot be deleted unseen after a conflict", async () => {
  const { tab, elsewhere, connection, rows, records } = await withEngine([saying(10, "One", "Two")]);
  const here = tab(unshared(memoryValues()));
  let refused = false;
  let added = false;
  const storage: ChatStorage = {
    ...here, changes: undefined,
    async sync(chat) {
      await here.sync?.(chat);
      if (!refused || added || chat !== id(10)) return;
      added = true;
      await elsewhere.write(recordsOf(saying(10, "One", "Two", "Three"))[2]!);
      // Another tab gets the new list, without the message.
      await here.heads();
    },
    async records(...args) {
      // With the connection down, a read can fall back to the last complete copy.
      connection.up = !added;
      try { return await here.records(...args); } finally { connection.up = true; }
    },
  };
  const shown = new Set<string>();
  const engine = createChatEngine({
    transport: idleService(), storage, account: VAULT, device: memoryValues(),
    onChange: ({ conversations }) => {
      const chat = conversations.find((one) => one.id === id(10));
      if (added && chat?.state === rows.get(id(10))?.seq) shown.add(String(textsOf(chat)));
    },
  });
  await engine.load();
  engine.select(id(10));
  await engine.readAll();
  const first = engine.askedMessage(id(12));
  await elsewhere.write({ ...recordsOf({ ...aChat(10), title: "Renamed" }).at(-1)!, revision: 2 });
  connection.answer = (_, path) => { if (path.endsWith("/erase")) refused = true; };
  await expect(engine.erase(first, true)).rejects.toMatchObject({ kind: "conflict" });
  const second = engine.askedMessage(id(12));
  expect([added, second.state, records.get(id(13))?.revision]).toEqual([true, rows.get(id(10))?.seq, 1]);
  expect([...shown]).toEqual(["One,Two,Three"]);
  await engine.erase(second, true);
  expect(records.get(id(13))?.revision).toBe(2);
  engine.dispose();
});

test("a question about a chat in which a newer app wrote is never about more than the chat tells", async () => {
  const { tab, model, elsewhere } = await withEngine([saying(10, "One", "Two")]);
  const told: string[] = [];
  const engine: ReturnType<typeof createChatEngine> = createChatEngine({
    transport: idleService(), storage: tab(unshared(memoryValues())), account: VAULT, device: memoryValues(), retryDelay: () => 5,
    onChange: () => {
      const chat = engine?.state().conversations.find((one) => one.id === id(10));
      // What a question for the chat, or for this message of it, would hold at this very moment.
      const { state } = chat && engine.state().selectedId === chat.id ? engine.askedMessage(id(11)) : { state: undefined };
      if (chat && state === model.rows.get(id(10))!.seq) told.push(`${textsOf(chat)} ${chat.behind ?? chat.body ?? "whole"}`);
    },
  });
  await Promise.all([engine.load(), engine.verify()]);
  engine.select(id(10));
  await pause();
  expect(told.at(-1)).toBe("One,Two whole");
  told.length = 0;
  await elsewhere.write({ chat: id(10), id: id(12), revision: 2, data: JSON.stringify({ version: 99, value: {} }) });
  for (let tries = 0; tries < 100 && !told.length; tries++) await pause();
  await pause();
  expect([...new Set(told)]).toEqual(["One,Two newer"]);
  engine.dispose();
});

/** Devices with the whole store, over one service that answers. */
async function withStores() {
  const made = await devices([]);
  const runs = fakeService({ chats: made.tab(), answer: () => ({ text: "Answer" }) });
  const open = async () => {
    const store = createChatStore({
      account: VAULT, storage: made.tab(unshared(memoryValues())), device: memoryValues(), online: () => true,
      transport: { ...runs.transport, listModels: async () => chatModels({ data: [{ id: "m" }] }) },
    });
    await pause();
    return store;
  };
  const until = async (met: () => unknown) => { for (let tries = 0; tries < 100 && !met(); tries++) await pause(); };
  const said = (store: Awaited<ReturnType<typeof open>>) => activePath(store.selected()).map((message) => message.erased ? "erased" : textOf(message));
  return { ...made, open, until, said };
}

test("the message that was deleted last comes back, out of the bin with its chat", async () => {
  const { open, until, said, rows } = await withStores();
  const store = await open();
  store.engine.send({ text: "Only" }, "m");
  await until(() => said(store).join() === "Only,Answer" && !store.engine.waits());
  const [question, answer] = activePath(store.selected());
  const { id: chat } = store.selected();
  await pause();
  await store.engine.erase(store.engine.askedMessage(answer!.id), false);
  await until(() => !store.engine.waits());
  await pause();
  await store.engine.erase(store.engine.askedMessage(question!.id), false);
  await until(() => rows.get(chat)!.binned_until);
  const entry = (await store.engine.removed()).entries.find(({ message }) => message?.text === "Only")!;
  await store.engine.bringBack(entry);
  store.engine.select(chat);
  await until(() => said(store).includes("Only"));
  expect([said(store), rows.get(chat)!.binned_until, store.selected().binnedUntil]).toEqual([["Only"], undefined, undefined]);
});

test("a message whose picture had to go comes back with a place for it, and its chat goes on on every device", async () => {
  const { open, until, said, model, blobs } = await withStores();
  const store = await open();
  const picture = { type: "image" as const, id: id(70), name: "a.png", dataUrl: "data:image/png;base64,AAAA" };
  store.engine.send({ text: "Look", attachments: [picture] }, "m");
  await until(() => said(store).join() === "Look,Answer" && !store.engine.waits());
  await pause();
  await store.engine.erase(store.engine.askedMessage(activePath(store.selected())[0]!.id), false);
  await pause();
  // Of the two the picture goes first.
  model.evict(1);
  expect([blobs.size, model.hidden().length]).toEqual([0, 1]);
  const { entries: [entry], evicted } = await store.engine.removed();
  await store.engine.bringBack(entry!);
  const other = await open();
  for (const device of [store, other]) {
    device.engine.select(store.selected().id);
    await until(() => said(device)[0] === "Look");
    const { body, behind, messages } = device.selected();
    expect([body, behind, messages.find(({ role }) => role === "user")!.parts[0], evicted]).toEqual([undefined, undefined, { ...picture, dataUrl: "" }, true]);
  }
  const whole = await other.engine.readWhole();
  expect([whole.partial.size, other.engine.send({ text: "Go on" }, "m")]).toEqual([1, true]);
  await until(() => said(other)[3] === "Answer");
  expect(said(other).slice(2)).toEqual(["Go on", "Answer"]);
});

test("a draft and a queued message wait on the device while their chat can come back, and go when it cannot", async () => {
  const { open, until, said, model } = await withStores();
  const [one, two] = [await open(), await open()];
  one.engine.send({ text: "First" }, "m");
  await until(() => said(one).join() === "First,Answer" && !one.engine.waits());
  const { id: chat } = one.selected();
  const isListed = (store: typeof one) => store.conversations().some(({ id }) => id === chat);
  await until(() => isListed(two));
  two.engine.select(chat);
  await until(() => said(two).length === 2);
  two.unsent.writeDraft((draft) => ({ ...draft, text: "Queued" }));
  two.unsent.enqueueDraft("m");
  two.unsent.writeDraft((draft) => ({ ...draft, text: "A draft" }));
  const written = () => [two.unsent.draft(chat).text, two.unsent.any()];
  const remove = async () => { one.engine.remove(chat, await one.engine.asked([chat])); await until(() => !isListed(two)); await two.unsent.flush(); };
  await remove();
  expect(two.unsent.any()).toBe(false);
  await one.engine.bringBack((await one.engine.removed()).entries[0]!);
  await until(() => isListed(two));
  two.engine.select(chat);
  await until(() => said(two).length === 2);
  expect([written(), two.unsent.queue().map(({ text }) => text), said(two)]).toEqual([["A draft", true], ["Queued"], ["First", "Answer"]]);
  // Here it had to go before the other device heard of it.
  await until(() => isListed(one));
  one.engine.remove(chat, await one.engine.asked([chat]));
  await until(() => model.hidden().length);
  model.evict(9);
  await until(() => !isListed(two));
  await two.unsent.flush();
  expect([two.unsent.draft(chat).text, two.unsent.any()]).toEqual(["", false]);
});

test("a file that was taken out of a project is not offered to be brought back, as the question says", async () => {
  const { open } = await withStores();
  const { engine } = await open();
  const made = await engine.saveProject({ name: "Garden", instructions: "", files: [{ id: id(80), name: "plan.txt", mediaType: "text/plain", size: 4, textSize: 4, text: "Plan" }] });
  await engine.saveProject({ name: "Garden", instructions: "", files: [] }, made);
  expect([(await engine.removed()).entries, SAYS.projectFile]).toEqual([[], ["project.fileFinal"]]);
});

test("a message that never arrived is deleted without a connection, and one that did all the same goes once there is one", async () => {
  for (const arrived of [false, true]) {
    const { tab, connection, records } = await devices([]);
    const elsewhere = tab();
    await elsewhere.write(recordsOf(saying(10, "Bread"))[0]!);
    await elsewhere.write(recordsOf(saying(10, "Bread"))[1]!);
    const refused = { ...idleService(), start: () => Promise.reject(new ChatError("tooLarge", "Refused.")) };
    const engine = createChatEngine({ transport: refused, storage: tab(unshared(memoryValues())), account: VAULT, device: memoryValues(), retryDelay: () => 5, onChange: () => {} });
    await Promise.all([engine.load(), engine.verify()]);
    engine.select(id(10));
    await pause();
    const now = () => engine.state().conversations.find((one) => one.id === id(10))!;
    connection.up = false;
    expect(engine.edit(id(11), { text: "Rolls" }, "m")).toBe(true);
    await pause();
    const rolls = now().messages.find((message) => textOf(message) === "Rolls")!;
    if (arrived) await elsewhere.write({ chat: id(10), id: rolls.id, revision: 1, data: encode({ ...rolls }) });
    // What is stored waits for a connection, as before.
    expect(await engine.erase(engine.askedMessage(id(11)), false).then(() => "deleted", () => "refused")).toBe("refused");
    await engine.erase(engine.askedMessage(rolls.id), false);
    expect([textsOf(now())!.includes("Rolls"), textsOf(now())!.includes("Bread")]).toEqual([false, true]);
    connection.up = true;
    const stored = () => { const record = records.get(rolls.id); return record && decode<{ erased?: boolean }>(fromUtf8(fromBase64(record.ciphertext))).erased; };
    for (let tries = 0; tries < 100 && !stored(); tries++) await pause();
    expect([arrived, stored(), textsOf(now())!.includes("Rolls"), textsOf(now())!.includes("Bread")]).toEqual([arrived, true, false, true]);
    engine.dispose();
  }
});

test("a copy can finish saving after its first message arrived without an answer and was deleted offline", async () => {
  const { open, connection, records, elsewhere } = await withEngine([saying(10, "One", "Two", "Three", "Four")]);
  const { engine } = await open();
  engine.select(id(10));
  await engine.readAll();
  connection.answer = (method, path) => {
    if (method === "PUT" && path.includes("/records/")) {
      connection.answer = undefined;
      connection.up = false;
      throw new Unanswered();
    }
  };
  engine.branch(id(14), "Copy");
  await engine.saved();
  const copy = engine.state().selectedId;
  const [first] = [...records.values()].filter((record) => record.chat_id === copy);
  if (!first || copy === id(10)) throw new Error("Missing copy.");
  expect([connection.up, records.has(copy)]).toEqual([false, false]);
  await engine.erase(first.id, false);
  await engine.saved();
  connection.up = true;
  engine.rename(copy, "Renamed");
  await engine.saved();
  const stored = await elsewhere.records([copy]);
  expect([stored.length, records.has(copy), Boolean(engine.state().history.unsaved)]).toEqual([5, true, false]);
  expect(decode<{ erased?: boolean }>((await elsewhere.record(copy, first.id))?.data ?? "").erased).toBe(true);
  engine.dispose();
});

test("a chat that was just begun with a turn is not deleted with what another device wrote there before this one heard of it", async () => {
  const { tab, model, rows } = await devices([]);
  const [here, elsewhere] = [tab(unshared(memoryValues())), tab()];
  await here.heads();
  const [question, head] = [recordsOf(saying(10, "New"))[0]!, recordsOf(saying(10, "New"))[1]!];
  // As the service does it at the start of a turn.
  const turn = await here.sealTurn({ chat: id(10), records: [question, head], reply: { id: id(12), parentId: id(11), createdAt: 1, baseRevision: 0 } }, false);
  await model.act("PUT", `/v1/chats/${id(10)}`, utf8(JSON.stringify(turn.new_chat)));
  for (const { id: record, ...sealed } of turn.records) await model.act("PUT", `/v1/chats/${id(10)}/records/${record}`, utf8(JSON.stringify(sealed)));
  await here.keepTurn(turn);
  await elsewhere.write({ ...question, id: id(13), data: encode({ role: "user", id: id(13), parentId: id(11), createdAt: 2, parts: [{ type: "text", text: "From elsewhere" }] }) });
  await here.write({ ...head, revision: head.revision + 1 }).catch(() => {});
  await here.remove({ chat: id(10), state: undefined });
  await pause();
  expect(rows.get(id(10))!.deleted).toBe(false);
});

test("a message whose file was lost shows again once its chat is back from a deletion that was refused", async () => {
  const { open, elsewhere, values } = await withEngine([saying(10, "One", "Two")]);
  const { engine, chat } = await open();
  engine.select(id(10));
  await pause();
  const asked = await engine.asked([id(10)]);
  await elsewhere.write({ ...recordsOf(saying(10, "One", "Two", "Three")).find((record) => record.id === id(13))! });
  await pause();
  await values.removeItem(`record/${id(10)}/${id(12)}`);
  engine.remove(id(10), asked);
  for (let tries = 0; tries < 100 && !chat(10); tries++) await pause();
  engine.select(id(10));
  for (let tries = 0; tries < 100 && textsOf(chat(10))?.length !== 3; tries++) await pause();
  expect([textsOf(chat(10)), chat(10)!.behind]).toEqual([["One", "Two", "Three"], undefined]);
  engine.dispose();
});

test("an export without a connection has what shows, though the copy lost it, and says that it is not whole", async () => {
  const { open, values, connection } = await withEngine([saying(10, "One", "Two")]);
  const { engine } = await open();
  engine.select(id(10));
  await pause();
  connection.up = false;
  for (const key of await values.keysOf("record/")) await values.removeItem(key);
  const { chats, partial, unread } = await engine.readWhole();
  expect([chats.map(textsOf), [...partial], unread]).toEqual([[["One", "Two"]], [id(10)], []]);
  engine.dispose();
});

test("an export without a connection has every chat of this device, though it lost its note of how far the list goes", async () => {
  const { open, values, connection } = await withEngine([saying(10, "One"), saying(20, "Two")]);
  const { engine } = await open();
  await engine.readAll();
  engine.dispose();
  connection.up = false;
  const again = (await open()).engine;
  for (const key of await values.keysOf("cursor/")) await values.removeItem(key);
  const { chats, unread, heard } = await again.readWhole();
  expect([chats.map(textsOf).sort(), unread, heard]).toEqual([[["One"], ["Two"]], [], false]);
  again.dispose();
});

test("a chat that was deleted and brought back elsewhere shows all of itself, also when the connection broke between two pages of it", async () => {
  const texts = ["1", "2", "3", "4", "5", "6", "7", "8"];
  const { open, elsewhere, connection } = await withEngine([saying(10, ...texts)], 3);
  // It stops asking after some tries. The connection is back long before that.
  const { engine, chat } = await open(100);
  engine.select(id(10));
  for (let tries = 0; tries < 100 && textsOf(chat(10))?.length !== 8; tries++) await pause();
  engine.create();
  await elsewhere.heads();
  await remove(elsewhere, id(10));
  for (let tries = 0; tries < 100 && chat(10); tries++) await pause();
  let pages = 0;
  connection.answer = (method, path) => { if (path.includes(`chat=${id(10)}`) && (pages += 1) === 2) connection.up = false; };
  await elsewhere.bringBack!(id(10));
  for (let tries = 0; tries < 100 && !chat(10); tries++) await pause();
  engine.select(id(10));
  for (let tries = 0; tries < 20 && connection.up; tries++) await pause();
  await pause();
  // While something is missing the chat says so.
  expect([connection.up, textsOf(chat(10))?.length === 8 || Boolean(chat(10)!.behind ?? chat(10)!.body)]).toEqual([false, true]);
  connection.up = true;
  engine.reconnect();
  for (let tries = 0; tries < 100 && textsOf(chat(10))?.length !== 8; tries++) await pause();
  expect([textsOf(chat(10)), chat(10)!.behind]).toEqual([texts, undefined]);
  engine.dispose();
});

test("a question that arrives from another window reports its receipt", async () => {
  const { tab } = await devices([]);
  const elsewhere = tab();
  for (const record of recordsOf(saying(10, "One"))) await elsewhere.write(record);
  const received: string[] = [];
  const engine = createChatEngine({
    transport: idleService(), storage: tab(sharedCopy(memoryValues(), async () => {})), account: VAULT, device: memoryValues(),
    retryDelay: () => 5, onChange: () => {}, onStored: (message) => { received.push(message); },
  });
  await Promise.all([engine.load(), engine.verify()]);
  await pause();
  engine.select(id(10));
  await pause();
  engine.dispose();
  expect(received).toEqual([id(11)]);
});

const both = ["Earlier", "Same words", "Reply", "Same words", "Reply"];
for (const [name, way, whole] of [
  ["the same words written in two tabs and sent through the queue are two questions, each with its reply", "draft", both],
  ["the same words sent in two tabs while the connection is proven are two questions, each with its reply", "proof", both],
  ["one queued message shows in one of two tabs, and is one question", "queued", both.slice(0, 3)],
  ["one queued message that two tabs send in the same moment is one question", "at once", both.slice(0, 3)],
  ["one queued message that two tabs send in the same moment is one question, also when one device write is slow", "slow", both.slice(0, 3)],
] as const) test(name, async () => {
  const isQueued = way !== "draft" && way !== "proof";
  const made = await devices([]);
  /** Where each of the questions was stored. */
  const parents = new Map<string, Set<unknown>>();
  made.connection.answer = () => {
    for (const { id, ciphertext } of made.records.values()) {
      const text = ciphertext && fromUtf8(fromBase64(ciphertext));
      if (text && text.includes('"user"') && text.includes("Same words")) parents.set(id, (parents.get(id) ?? new Set()).add(decode<{ parentId?: unknown }>(text).parentId));
    }
  };
  const elsewhere = made.tab();
  for (const record of recordsOf(saying(10, "Earlier"))) await elsewhere.write(record);
  const copy = sharedCopy(memoryValues(), async () => {});
  const device = { ...memoryStorage(), alone: inTurns() };
  const open = async (slow = 0) => {
    const lifetime = new AbortController();
    const storage = made.tab(copy);
    const { transport } = fakeService({ chats: storage, answer: () => ({ text: "Reply" }) });
    let page: ReturnType<typeof createUnsent> | undefined;
    const engine = createChatEngine({
      transport, storage, account: VAULT, device: memoryValues(), retryDelay: () => 5, onChange: (next) => state.set(next), onStored: (message) => page?.noteStored(message),
    });
    const state = signal(engine.state());
    await Promise.all([engine.load(), engine.verify()]);
    await pause();
    engine.select(id(10));
    await pause();
    const leave = mount(() => {
      page = createUnsent({
        engine, state, storage, device: Promise.resolve({ ...device, write: async (record) => { await new Promise((resolve) => setTimeout(resolve, slow)); await device.write(record); } }), loaded: Promise.resolve(), signal: lifetime.signal,
        open: () => true, modelFor: () => "m", takes: () => true, onLeft: () => {}, onHeld: () => {},
      });
      return null;
    });
    await pause();
    if (!page) throw new Error("The tab did not open.");
    return {
      unsent: page, texts: () => activePath(engine.state().conversations.find((one) => one.id === id(10))!).map((message) => textOf(message)),
      close: () => { lifetime.abort(); leave(); engine.dispose(); },
    };
  };
  const before = await open();
  before.unsent.writeDraft((draft) => ({ ...draft, text: "Same words" }));
  if (isQueued) before.unsent.enqueueDraft("m");
  else before.unsent.writeDraft((draft) => ({ ...draft, text: "" }));
  await before.unsent.flush();
  before.close();
  const tabs = [await open(), await open(way === "slow" ? 120 : 0)];
  if (way === "at once" || way === "slow") {
    tabs.forEach(({ unsent }) => unsent.sendQueued());
    for (let tries = 0; tries < 80 && tabs.some(({ unsent }) => unsent.queue().length || unsent.pending().length); tries++) await pause();
    await pause();
    await pause();
  } else
  for (const [at, { unsent, texts }] of tabs.entries()) {
    if (!isQueued) unsent.writeDraft((draft) => ({ ...draft, text: "Same words" }));
    else if (!at) expect(tabs.map((tab) => tab.unsent.queue().map(({ text }) => text))).toEqual([["Same words"], []]);
    if (way === "draft") unsent.enqueueDraft("m");
    if (way === "proof") unsent.sendWhenProven();
    else unsent.sendQueued();
    for (let tries = 0; tries < 50 && texts().length < (at ? whole.length : 3); tries++) await pause();
    await pause();
  }
  expect(tabs[1]!.texts()).toEqual(whole);
  tabs.forEach(({ close }) => close());
  await pause();
  const later = await open();
  expect([later.texts(), later.unsent.queue(), later.unsent.pending()]).toEqual([whole, [], []]);
  expect([...parents.values()].map(({ size }) => size)).toEqual(isQueued ? [1] : [1, 1]);
  later.close();
});
