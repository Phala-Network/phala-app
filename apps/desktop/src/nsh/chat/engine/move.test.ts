import { expect, test } from "nsh/test";
import { openZip } from "../documents/zip";
import { createChatEngine } from "./engine";
import { idleService } from "./fake-service";
import { readExport } from "./import";
import { readOldPackage } from "./import-redpill";
import { toJson } from "./history";
import { history, type OldData, openedChat, packageOf, plainChat, said } from "./old-chats-fixture";
import { type ChatStorage, memoryStorage, memoryValues } from "./storage";
import { decodeMessage } from "./stored";
import { activePath, textOf, versionsOf } from "./tree";
import { ChatError, type Conversation } from "./types";

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const one = [said("m1", null, "user", "Hi", { files: [{ type: "image", url: PNG }] }), said("m2", "m1", "assistant", "Hello")] as const;
const more = [...one, said("m3", "m2", "user", "How are you?"), said("m4", "m3", "assistant", "Well")];
const trip = (messages: readonly [string, Record<string, unknown>][], about = {}) => plainChat("trip", "Trip", { history: history(...messages) }, about);
const work = openedChat("work", "Work", history(said("w1", null, "user", "Plan"), said("w2", "w1", "assistant", "Yes")));

async function device(storage: ChatStorage) {
  const engine = createChatEngine({ transport: idleService(), storage, account: "account", device: memoryValues(), onChange: () => {}, retryDelay: () => 1 });
  await Promise.all([engine.verify(), engine.load()]);
  const move = async (data: OldData, stop = new AbortController(), onProgress = (_done: number) => {}) => {
    const file = await packageOf(data);
    const old = await readOldPackage(() => openZip(file, 1e8), { now: 1_800_000_000_000, missing: () => "[missing]", lostBefore: "[lost]" });
    if (!old || old === "newer") throw new Error("No package.");
    return engine.moveChats(old.chats, old.read, old.projects, stop.signal, onProgress);
  };
  const open = async (title: string) => {
    const { id } = engine.state().conversations.find((chat) => chat.title === title)!;
    await engine.readAll([id]);
    return engine.state().conversations.find((chat) => chat.id === id)!;
  };
  return { engine, move, open, titles: () => engine.state().conversations.flatMap(({ title }) => title || []).sort() };
}
const path = (chat: Conversation) => activePath(chat).map(textOf);

test("a package comes over whole, the same one again changes nothing, and a later one adds what is new", async () => {
  const storage = memoryStorage();
  const writes: string[] = [];
  const { engine, move, open, titles } = await device({ ...storage, write: async (record) => { writes.push(record.id); await storage.write(record); } });
  const folders = { "folders.json": [{ id: "sea", name: "Sea", data: { system_prompt: "Metric." }, created_at: 1 }] };
  const first = { chats: [trip(one, { pinned: true, folder_id: "sea" }), work], more: folders };
  expect(await move(first)).toEqual({ added: 2, grown: 0, same: 0, messages: 4, leftOut: [], whole: true });
  const chat = await open("Trip");
  expect([path(chat), chat.pinned, chat.project === engine.state().projects[0]!.id, chat.messages[0]!.parts[0]]).toMatchObject([["Hi", "Hello"], true, true, { type: "image", dataUrl: PNG }]);

  const before = await storage.heads();
  writes.length = 0;
  expect(await move(first)).toEqual({ added: 0, grown: 0, same: 2, messages: 0, leftOut: [], whole: true });
  expect([writes, await storage.heads(), engine.state().projects.length]).toEqual([[], before, 1]);

  // The user goes on here, and went on in the old app too, where a reply was also changed.
  const changed = [more[0]!, said("m2", "m1", "assistant", "Hello again"), ...more.slice(2)];
  expect(await move({ ...first, chats: [trip(changed, { updated_at: 1_780_000_000, folder_id: "sea" }), work] })).toEqual({ added: 0, grown: 1, same: 1, messages: 3, leftOut: [], whole: true });
  const grown = await open("Trip");
  expect([path(grown), versionsOf(grown, activePath(grown)[1]!).map(textOf).sort(), grown.updatedAt, titles()]).toEqual([["Hi", "Hello", "How are you?", "Well"], ["Hello", "Hello again"], 1_780_000_000_000, ["Trip", "Work"]]);
  expect((await move({ ...first, chats: [trip(changed), work] })).messages).toBe(0);
  engine.dispose();
});

test("what the user changed or deleted here stays so, and what shows stays in view", async () => {
  const storage = memoryStorage();
  const { engine, move, open, titles } = await device(storage);
  await move({ chats: [trip(one), work] });
  const chat = await open("Trip");
  engine.select(chat.id);
  engine.rename(chat.id, "Mine");
  await engine.erase(chat.messages[1]!.id, false);
  await engine.saved();
  const gone = engine.state().conversations.find(({ title }) => title === "Work")!.id;
  engine.remove(gone);
  await engine.saved();
  // As the service does for 90 days.
  const marked: ChatStorage = { ...storage, idFor: async (name, id) => { if (id === gone) throw new ChatError("conflict", "Deleted."); return storage.idFor(name, id); } };
  const again = await device(marked);
  const moved = await again.move({ chats: [trip(more), work] });
  expect([moved, again.titles()]).toEqual([{ added: 0, grown: 1, same: 0, messages: 2, leftOut: [{ title: "Work", why: "deleted" }], whole: true }, ["Mine"]]);
  expect((await again.open("Mine")).messages.map((message) => message.erased ? "deleted" : textOf(message))).toEqual(["Hi", "deleted", "How are you?", "Well"]);
  await again.engine.bin(chat.id);
  expect((await again.move({ chats: [trip(more)] })).leftOut).toEqual([{ title: "Trip", why: "binned" }]);
  expect(titles().length).toBe(1);
  for (const { engine: each } of [{ engine }, again]) each.dispose();
});

test("one that breaks off shows no half chat, and the next one goes on where it ended, on another device too", async () => {
  const storage = memoryStorage();
  let left = 2;
  const first = await device({ ...storage, write: async (record) => { if (left-- <= 0) throw new ChatError("network", "Gone."); await storage.write(record); } });
  const broken = await first.move({ chats: [trip(more), work] });
  expect([broken.whole, broken.stopped?.kind, first.titles()]).toEqual([false, "network", []]);
  first.engine.dispose();
  const second = await device(storage);
  expect([second.engine.state().history.unreadable, second.titles()]).toEqual([0, []]);
  // Two devices at the same time make one of each.
  const third = await device(storage);
  const both = await Promise.all([second.move({ chats: [trip(more), work] }), third.move({ chats: [trip(more), work] })]);
  expect(both.map(({ whole, leftOut }) => [whole, leftOut])).toEqual([[true, []], [true, []]]);
  expect((await storage.heads()).length).toBe(2);
  const last = await device(storage);
  expect([path(await last.open("Trip")), path(await last.open("Work"))]).toEqual([["Hi", "Hello", "How are you?", "Well"], ["Plan", "Yes"]]);
  const stop = new AbortController();
  const stopped = await last.move({ chats: [trip(more), work] }, stop, () => stop.abort());
  expect(stopped.whole).toBe(false);
  for (const { engine } of [second, third, last]) engine.dispose();
});

test("it counts as done only when the service gives back what was sent, and a chat that is too large is named whole", async () => {
  const storage = memoryStorage();
  const spoiled = await device({ ...storage, stored: async (chat) => (await storage.records([chat])).map((record) => record.data.includes("Yes") ? { ...record, data: record.data.replace("Yes", "No") } : record) });
  expect((await spoiled.move({ chats: [trip(one), work] })).leftOut).toEqual([{ title: "Work", why: "differs" }]);
  const lost = await device({ ...memoryStorage(), storedBlob: async () => undefined });
  expect((await lost.move({ chats: [trip(one)] })).leftOut).toEqual([{ title: "Trip", why: "differs" }]);
  const other = memoryStorage();
  const large = await device(other);
  const long = plainChat("long", "Long", { history: history(said("m1", null, "user", "Hi"), said("m2", "m1", "assistant", "x".repeat(1024 * 1024))) });
  expect([await large.move({ chats: [long, work] }), (await other.heads()).length]).toMatchObject([{ added: 1, leftOut: [{ title: "Long", why: "tooLarge" }], whole: true }, 1]);
  await expect((await device({ ...other, sync: () => Promise.reject(new ChatError("network", "None.")) })).move({ chats: [work] })).rejects.toThrow();
  for (const { engine } of [spoiled, lost, large]) engine.dispose();
});

test("a chat that came back with our own export is known too, and an edited message is a new one", async () => {
  const storage = memoryStorage();
  const first = await device(storage);
  await first.move({ chats: [trip(one)] });
  const { chats } = await first.engine.readWhole();
  const file = JSON.parse(toJson(chats, [], { instructions: "" }, 1));
  const other = await device(memoryStorage());
  const read = readExport(file, { newId: () => crypto.randomUUID(), now: 1, missing: () => "" })!;
  await other.engine.importChats(read.chats, [], new AbortController().signal, () => {});
  expect(await other.move({ chats: [trip(more)] })).toMatchObject({ added: 0, grown: 1, messages: 2, leftOut: [] });
  expect(path(await other.open("Trip"))).toEqual(["Hi", "Hello", "How are you?", "Well"]);
  const { id, messages: [asked] } = await first.open("Trip");
  first.engine.select(id);
  first.engine.edit(asked!.id, { text: "Else" }, "m");
  await first.engine.saved();
  const edited = (await storage.records([id])).filter((record) => record.id !== id).map(({ data }) => decodeMessage(data)).find((message) => textOf(message) === "Else")!;
  expect(edited.origin).toBe(undefined);
  for (const { engine } of [first, other]) engine.dispose();
});
