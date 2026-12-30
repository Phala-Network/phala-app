import { expect, test } from "nsh/test";
import { createChatEngine, type ProjectDraft } from "./engine";
import { type ChatStorage, memoryStorage, memoryValues } from "./storage";
import { activePath } from "./tree";
import { CHANNEL_CHECKS, type ChatTransport, type Turn } from "./types";
import { contextOf } from "./wire";

const file = (id: string, text?: string): ProjectDraft["files"][number] => ({ id, name: `${id}.txt`, mediaType: "text/plain", size: 9, textSize: 9, text });

async function device(storage: ChatStorage) {
  const sent: Turn[] = [];
  const transport: ChatTransport = {
    verify: async (_signal, report) => report({ at: 1, checks: CHANNEL_CHECKS.map((id) => ({ id, passed: true })), facts: [], evidence: {} }),
    listModels: async () => [], features: async () => ({}), transcribe: async () => ({ text: "" }), check: async () => ({ state: "verified" }),
    async start(turn) {
      sent.push(turn);
      for (const record of turn.store!.records) await storage.write(record);
      return { startedAt: 1, created: true };
    },
    async *follow() { yield { cursor: 1, at: 1, event: { type: "end", state: "done" } }; },
    cancel: async () => {},
  };
  const engine = createChatEngine({ transport, storage, account: "account", device: memoryValues(), onChange: () => {} });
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
  const { id } = await first.engine.saveProject({ name: "Kitchen", instructions: "", files: [file("a", "A"), file("b", "B")] });
  const second = await device(storage);
  await first.engine.saveProject({ name: "New kitchen", instructions: "", files: [file("b"), file("c", "C")] }, id);
  const merged = await second.engine.saveProject({ name: "Kitchen", instructions: "Metric.", files: [file("a"), file("b"), file("d", "D")] }, id);
  expect([merged.name, merged.instructions, merged.files.map((found) => found.id)]).toEqual(["New kitchen", "Metric.", ["b", "c", "d"]]);
  expect([await storage.readBlob(id, "a"), await storage.readBlob(id, "d")]).toEqual([undefined, "D"]);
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
