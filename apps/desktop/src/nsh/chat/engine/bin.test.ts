import { expect, test } from "nsh/test";
import { createChatEngine } from "./engine";
import { idleService } from "./fake-service";
import { type ChatStorage, type KeyValues, memoryValues, plainStorage } from "./storage";
import { recordsOf } from "./stored";
import { ChatError, type Conversation } from "./types";
import { offered } from "./trial";

// Each of them still works for when it is offered again.
for (const way of Object.keys(offered) as (keyof typeof offered)[]) offered[way] = true;

const DAY = 24 * 60 * 60 * 1000;
const transport = idleService();
const chat = (id: string): Conversation => ({
  id, title: `About ${id}`, createdAt: 1, updatedAt: 1, chosen: {},
  messages: [{ role: "user", id: `${id}-message`, parentId: null, createdAt: 1, parts: [{ type: "text", text: id }] }],
});

/** Two saved chats, and the apps that read them. */
async function saved() {
  const values = memoryValues();
  let time = DAY;
  const storage = plainStorage(values, "", () => time);
  for (const id of ["one", "two"]) for (const record of recordsOf(chat(id))) await storage.write(record);
  const start = async (client: ChatStorage = storage) => {
    const engine = createChatEngine({ transport, storage: client, account: "account", device: memoryValues(), onChange: () => {}, now: () => time });
    await engine.load();
    return { engine, find: (id: string) => engine.state().conversations.find((conversation) => conversation.id === id) };
  };
  return { values, storage, start, pass: (ms: number) => { time += ms; } };
}
const keysOf = async (values: KeyValues, id: string) => (await values.keys()).filter((key) => key.startsWith(`${id}/`));

test("a chat in the bin comes back whole on any device, and is really gone after 30 days", async () => {
  const { values, start, pass } = await saved();
  const { engine, find } = await start();
  engine.select("one");
  await engine.readAll(["one"]);
  engine.bin("one");
  expect(engine.state().selectedId).not.toBe("one");
  await engine.saved();
  expect(find("one")!.binnedUntil).toBe(31 * DAY);

  pass(29 * DAY);
  const other = await start();
  expect(other.find("one")!.binnedUntil).toBe(31 * DAY);
  expect(await other.engine.restore("one")).toBe("restored");
  await other.engine.readAll(["one"]);
  expect([other.find("one")!.binnedUntil, other.find("one")!.messages.length]).toEqual([undefined, 1]);

  other.engine.bin("one");
  await other.engine.saved();
  pass(30 * DAY);
  expect([(await start()).find("one"), await keysOf(values, "one")]).toEqual([undefined, []]);
  expect(await other.engine.restore("one")).toBe("gone");
  expect(other.find("one")).toBe(undefined);
});

test("a chat stays in the bin until a reload will find it restored", async () => {
  const { storage, start } = await saved();
  await storage.bin("one");
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const { engine, find } = await start({ ...storage, restore: async (id) => {
    await held;
    await storage.restore(id);
  } });
  const restoring = engine.restore("one");
  expect(find("one")!.binnedUntil).toBe(31 * DAY);
  release();
  expect(await restoring).toBe("restored");
  expect(find("one")!.binnedUntil).toBe(undefined);
  expect((await start()).find("one")!.binnedUntil).toBe(undefined);
});

test("who puts a chat into the bin learns whether it is there", async () => {
  const { storage, start } = await saved();
  const { engine, find } = await start({ ...storage, bin: async (chat) => {
    if (chat === "two") throw new ChatError("network", "No connection.");
    return storage.bin(chat);
  } });
  expect(await Promise.all(["one", "two"].map((id) => engine.bin(id)))).toEqual([true, false]);
  expect(find("two")!.binnedUntil).toBe(undefined);
});

test("emptying the bin deletes only what is in it", async () => {
  const { values, start } = await saved();
  const { engine, find } = await start();
  await engine.bin("one");
  await engine.emptyBin();
  await engine.saved();
  expect([find("one"), await keysOf(values, "one"), Boolean(find("two")), (await keysOf(values, "two")).length]).toEqual([undefined, [], true, 2]);
  expect(await engine.restore("one")).toBe("gone");
});

test("chats that could not all go are back, and go when it is tried again", async () => {
  const { storage, start } = await saved();
  let broken = true;
  const refuse = <Of, Done>(task: (chat: Of) => Promise<Done>) => async (chat: Of) => {
    if (broken && JSON.stringify(chat).includes("two")) throw new ChatError("network", "No connection.");
    return task(chat);
  };
  const { engine } = await start({ ...storage, bin: refuse(storage.bin), remove: refuse(storage.remove) });
  const shown = () => engine.state().conversations.filter(({ title }) => title).map(({ id, binnedUntil }) => [id, Boolean(binnedUntil)]);
  await engine.readAll();
  expect([await engine.binAll(), shown()]).toEqual(["left", [["one", true], ["two", false]]]);
  broken = false;
  expect([await engine.binAll(), shown()]).toEqual(["done", [["one", true], ["two", true]]]);

  broken = true;
  expect([await engine.emptyBin(), shown()]).toEqual(["left", [["two", true]]]);
  expect([await engine.removeAll(), shown()]).toEqual(["left", [["two", true]]]);
  expect(await engine.restore("two")).toBe("restored");
  await engine.readAll(["two"]);
  expect(engine.state().conversations.find(({ id }) => id === "two")!.messages.length).toBe(1);
  broken = false;
  expect([await engine.removeAll(), shown(), await storage.heads()]).toEqual(["done", [], []]);
});

test("a chat that another device put into the bin takes nothing new, and keeps what could not be saved for its return", async () => {
  const { storage, start } = await saved();
  const { engine, find } = await start({ ...storage, write: async (record) => {
    if ((await storage.heads()).some(({ chat, binnedUntil }) => chat === record.chat && binnedUntil)) throw new ChatError("binned", "In the bin.");
    return storage.write(record);
  } });
  await engine.verify();
  await storage.bin("one");
  engine.rename("one", "A better name");
  await engine.saved();
  expect([find("one")!.binnedUntil, engine.state().history.unsaved]).toEqual([31 * DAY, undefined]);
  engine.select("one");
  expect(engine.send({ text: "more" }, "m")).toBe(false);
  expect(await engine.restore("one")).toBe("restored");
  await engine.saved();
  expect((await start()).find("one")!.title).toBe("A better name");
});

test("a chat that could not be put into the bin is back in the list, and one that could not be restored stays in it", async () => {
  const { storage, start } = await saved();
  const down = () => Promise.reject(new ChatError("network", "None."));
  const first = await start({ ...storage, bin: down });
  first.engine.bin("one");
  await first.engine.saved();
  expect([first.find("one")!.binnedUntil, first.engine.state().history.unsaved]).toEqual([undefined, true]);
  await storage.bin("one");
  const second = await start({ ...storage, restore: down });
  expect(await second.engine.restore("one")).toBe("failed");
  expect(second.find("one")!.binnedUntil).toBe(31 * DAY);
});

test("deleting all chats means those there are now: one that is being saved goes too, and one that another device adds later stays", async () => {
  const { storage, start } = await saved();
  let go = () => {};
  const held = new Promise<void>((resolve) => { go = resolve; });
  const { engine } = await start({ ...storage, write: async (record) => { await held; await storage.write(record); } });
  await engine.readAll();
  engine.rename("one", "Renamed");
  const removed = engine.removeAll();
  await new Promise((resolve) => setTimeout(resolve, 5));
  for (const record of recordsOf(chat("three"))) await storage.write(record);
  go();
  expect(await removed).toBe("done");
  expect((await storage.heads()).map((head) => head.chat)).toEqual(["three"]);
});
