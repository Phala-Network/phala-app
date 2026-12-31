import { expect, test } from "nsh/test";
import { createChatEngine, type ProjectDraft } from "./engine";
import { fakeService } from "./fake-service";
import { type ChatStorage, memoryStorage, memoryValues } from "./storage";
import { encode } from "./stored";
import { activePath } from "./tree";
import type { Turn } from "./types";
import { contextOf } from "./wire";

const file = (id: string, text?: string): ProjectDraft["files"][number] => ({ id, name: `${id}.txt`, mediaType: "text/plain", size: 9, textSize: 9, text });

async function device(storage: ChatStorage) {
  const sent: Turn[] = [];
  const { transport } = fakeService({ chats: storage, answer: (turn) => { sent.push(turn); return {}; } });
  const engine = createChatEngine({ transport, storage, account: "account", device: memoryValues(), onChange: () => {}, retryDelay: () => 20 });
  await Promise.all([engine.verify(), engine.load()]);
  const send = async (text: string) => {
    expect(engine.send({ text }, "m")).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await engine.saved();
    return contextOf(sent.at(-1)!)[0]!;
  };
  return { engine, send, projects: () => engine.state().projects, chats: () => engine.state().conversations.filter(({ messages, body }) => body || messages.length) };
}

test("a chat in a project is asked with its instructions and files, on every device", async () => {
  const storage = memoryStorage();
  const first = await device(storage);
  first.engine.setInstructions("Be brief.");
  const project = await first.engine.saveProject({ name: " Kitchen ", instructions: "Metric units.", files: [file("plan", "3 by 4 metres")] });
  expect([project.name, project.files.map(({ id }) => id), "text" in project.files[0]!]).toEqual(["Kitchen", ["plan"], false]);
  first.engine.create({ project: project.id });
  await first.send("How many tiles?");

  const second = await device(storage);
  expect([second.projects(), second.chats().map((chat) => chat.project)]).toEqual([[project], [project.id]]);
  second.engine.select(second.chats()[0]!.id);
  await second.engine.readAll();
  const { role, content } = await second.send("And grout?");
  expect([role, String(content).startsWith("Be brief.\n\nMetric units.\n\n"), String(content).endsWith("File: plan.txt\n\n3 by 4 metres")]).toEqual(["system", true, true]);
  second.engine.setProject(second.engine.state().selectedId, undefined);
  expect((await second.send("Thanks")).content).toBe("Be brief.");
});

test("two devices change a project at the same time, and neither change is lost", async () => {
  const storage = memoryStorage();
  const first = await device(storage);
  const seen = await first.engine.saveProject({ name: "Kitchen", instructions: "", files: [file("a", "A"), file("b", "B")] });
  const second = await device(storage);
  await first.engine.saveProject({ name: "New kitchen", instructions: "", files: [file("b"), file("c", "C")] }, seen);
  const merged = await second.engine.saveProject({ name: "Kitchen", instructions: "Metric.", files: [file("a"), file("b"), file("d", "D")] }, seen);
  expect([merged.name, merged.instructions, merged.files.map((found) => found.id)]).toEqual(["New kitchen", "Metric.", ["b", "c", "d"]]);
  expect([await storage.readBlob(seen.id, "a"), await storage.readBlob(seen.id, "d")]).toEqual([undefined, "D"]);
});

test("a project whose saving failed after another device changed it keeps that change when it is saved again", async () => {
  const storage = memoryStorage();
  let failing = 0;
  const { engine } = await device({ ...storage, write: async (record) => {
    if (failing && failing-- === 1) throw new Error("No connection.");
    await storage.write(record);
  } });
  const seen = await engine.saveProject({ name: "Kitchen", instructions: "", files: [] });
  const second = await device(storage);
  await second.engine.saveProject({ name: "New kitchen", instructions: "", files: [] }, seen);
  failing = 2;
  const save = () => engine.saveProject({ name: "Kitchen", instructions: "Metric.", files: [] }, seen);
  expect(await save().catch(() => "failed")).toBe("failed");
  const { name, instructions } = await save();
  expect([name, instructions]).toEqual(["New kitchen", "Metric."]);
});

test("a project edited since an older one keeps what came to it meanwhile, and what is gone stays gone", async () => {
  const storage = memoryStorage();
  const { engine } = await device(storage);
  const seen = await engine.saveProject({ name: "Kitchen", instructions: "", files: [file("a", "A"), file("b", "B")] });
  // As another device leaves it while it is open here.
  await engine.saveProject({ name: "New kitchen", instructions: "", files: [file("b"), file("c", "C")] }, seen);
  const saved = await engine.saveProject({ name: "Kitchen", instructions: "Metric.", files: [file("a"), file("b"), file("d", "D")] }, seen);
  expect([saved.name, saved.instructions, saved.files.map(({ id }) => id)]).toEqual(["New kitchen", "Metric.", ["b", "c", "d"]]);
  expect([await storage.readBlob(seen.id, "c"), await storage.readBlob(seen.id, "d")]).toEqual(["C", "D"]);

  engine.removeProject(seen.id);
  await engine.saved();
  await expect(engine.saveProject({ name: "Kitchen", instructions: "Metric.", files: [file("b")] }, seen)).rejects.toThrow();
  expect((await device(storage)).projects()).toEqual([]);
});

test("a project is no chat: it stays when chats are deleted, and its chats stay when it is", async () => {
  const storage = memoryStorage();
  const { engine, send, projects, chats } = await device(storage);
  const { id } = await engine.saveProject({ name: "Kitchen", instructions: "Metric.", files: [file("a", "A")] });
  engine.create({ project: id });
  await send("One");
  await engine.setAutoDelete(7);
  engine.binAll();
  await engine.saved();
  expect((await storage.heads()).filter(({ chat }) => chat === id).map(({ binnedUntil, deleteAt }) => [binnedUntil, deleteAt])).toEqual([[undefined, undefined]]);
  engine.removeAll();
  await engine.saved();
  expect([(await device(storage)).projects().length, projects().length]).toEqual([1, 1]);

  engine.create({ project: id });
  await send("Two");
  engine.removeProject(id);
  await engine.saved();
  expect([await storage.readBlob(id, "a"), projects(), chats().map((chat) => activePath(chat).length)]).toEqual([undefined, [], [2]]);
  expect((await send("Three")).role).toBe("user");
});

test("an entry of a kind that a later version stores is no chat: it shows nowhere, and nothing done to all chats touches it", async () => {
  const storage = memoryStorage();
  const later = { chat: "later", id: "later", revision: 1, data: encode({ kind: "later", unfinished: true }) };
  await storage.write(later);
  const news = [{ chat: "later", head: later }];
  const { engine, send, projects, chats } = await device({
    ...storage, changes: async () => news.splice(0).length ? { changes: [{ chat: "later", head: later }], heard: true } : new Promise(() => {}),
  });
  await send("One");
  const shown = () => [chats().map(({ title }) => title), projects(), engine.state().history.unreadable];
  expect([news, shown()]).toEqual([[], [["One"], [], 0]]);
  const read: string[] = [];
  await engine.readTexts(new AbortController().signal, (texts) => read.push(...texts.keys()));
  expect([read, await engine.wholeProjects()]).toEqual([[], []]);

  // In the bin it is not listed, and is not deleted with what is.
  await storage.bin("later");
  expect((await device(storage)).chats().length).toBe(1);
  engine.emptyBin();
  await engine.saved();
  await storage.restore("later");
  await engine.setAutoDelete(1);
  engine.binAll();
  await engine.saved();
  engine.removeAll();
  await engine.saved();
  expect((await storage.heads()).filter(({ chat }) => chat !== "account")).toEqual([{ ...later, binnedUntil: undefined, deleteAt: undefined }]);
});

test("a project or chat that could not be deleted is deleted once it can be", async () => {
  const storage = memoryStorage();
  let broken = true;
  const { engine, send, chats } = await device({ ...storage, remove: async (id) => { if (broken) throw new Error("No connection."); await storage.remove(id); } });
  const project = await engine.saveProject({ name: "Kitchen", instructions: "", files: [file("a", "A")] });
  engine.create({ project: project.id });
  await send("Hello");
  engine.removeProject(project.id);
  engine.remove(chats()[0]!.id);
  await engine.saved();
  expect([engine.state().history.unsaved, (await storage.heads()).length]).toEqual([true, 2]);
  broken = false;
  await new Promise((resolve) => setTimeout(resolve, 60));
  await engine.saved();
  expect([engine.state().history.unsaved, await storage.heads(), await storage.readBlob(project.id, "a")]).toEqual([undefined, [], undefined]);
});
