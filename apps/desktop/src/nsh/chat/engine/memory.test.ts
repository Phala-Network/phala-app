import { expect, test } from "nsh/test";
import { createChatEngine } from "./engine";
import { fakeService } from "./fake-service";
import { withAnswer } from "./memory";
import { type ChatStorage, type HeadChange, memoryStorage, memoryValues } from "./storage";
import { textOf } from "./tree";
import type { Memory, Turn } from "./types";
import { contextOf } from "./wire";

const memory = (text: string): Memory => ({ id: text, text, createdAt: 1 });
const texts = (memories: readonly Memory[] = []) => memories.map(({ text }) => text);

/** The service answers every unstored question with `answer`. */
async function device(storage: ChatStorage, answer: () => string) {
  const sent: Turn[] = [];
  const { transport } = fakeService({ chats: storage, answer: (turn) => {
    sent.push(turn);
    return { text: turn.store ? "Reply" : answer() };
  } });
  const engine = createChatEngine({ transport, storage, account: "account", device: memoryValues(), onChange: () => {}, retryDelay: () => 20 });
  await Promise.all([engine.verify(), engine.load()]);
  return {
    engine, sent, memories: () => texts(engine.state().settings.memories),
    async send(text: string) {
      sent.length = 0;
      expect(engine.send({ text }, "m")).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 10));
      await engine.saved();
    },
  };
}

test("only when it is on, a question adds to what later chats know, on every device", async () => {
  const storage = memoryStorage();
  const first = await device(storage, () => "ADD Lives in Lisbon.");
  await first.send("I live in Lisbon.");
  expect([first.sent.length, first.memories()]).toEqual([1, []]);

  first.engine.setMemory({ remember: true });
  first.engine.create();
  await first.send("> I live in Rome.\n\nI live in Lisbon.");
  const question = first.sent[1]!;
  expect([textOf(question.messages[0]!), question.store, first.memories()]).toEqual(["I live in Lisbon.", undefined, ["Lives in Lisbon."]]);
  expect(first.engine.state().settings.memories![0]!.from).toBe(first.sent[0]!.messages[0]!.id);

  const second = await device(storage, () => "NONE");
  // What was asked for the list is no chat.
  expect(second.engine.state().conversations.map(({ title }) => title).filter(Boolean)).toEqual(["I live in Lisbon.", "I live in Lisbon."]);
  await second.send("Where can I swim?");
  expect(String(contextOf(second.sent[0]!)[0]!.content)).toContain("- Lives in Lisbon.");
  second.engine.setMemory({ remember: undefined });
  second.engine.create();
  await second.send("And run?");
  expect([contextOf(second.sent[0]!)[0]!.role, second.memories()]).toEqual(["user", ["Lives in Lisbon."]]);
});

test("a temporary chat neither uses nor adds to it, and another answer to a question adds nothing", async () => {
  const { engine, sent, send, memories } = await device(memoryStorage(), () => "ADD More.");
  engine.setMemory({ remember: true, memories: [memory("Lives in Lisbon.")] });
  engine.create({ temporary: true });
  await send("My secret");
  expect([sent.map((turn) => contextOf(turn)[0]!.role), memories()]).toEqual([["user"], ["Lives in Lisbon."]]);
  engine.create();
  await send("Hello");
  engine.setMemory({ memories: [] });
  sent.length = 0;
  engine.retry(engine.state().conversations.find(({ id }) => id === engine.state().selectedId)!.messages.at(-1)!.id, "m");
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect([sent.length, memories()]).toEqual([1, []]);
});

test("two devices change the list at the same time, and neither change is lost", async () => {
  const storage = memoryStorage();
  const first = await device(storage, () => "");
  first.engine.setMemory({ remember: true, memories: [memory("a"), memory("b")] });
  await first.engine.saved();
  const second = await device(storage, () => "");
  first.engine.setMemory({ memories: [memory("b"), memory("c")] });
  await first.engine.saved();
  second.engine.setMemory({ memories: [memory("a"), memory("b"), memory("d")] });
  await second.engine.saved();
  expect(second.memories()).toEqual(["b", "d", "c"]);
});

test("a list edited since an older one keeps what came to it meanwhile, and what is gone stays gone", async () => {
  const { engine, memories } = await device(memoryStorage(), () => "");
  const seen = [memory("a"), memory("b"), memory("c")];
  // As it is once another device removed "a", and a reply added "d".
  engine.setMemory({ memories: [memory("b"), memory("c"), memory("d")] });
  engine.setMemory({ memories: [memory("a"), memory("new"), memory("c")] }, seen);
  expect(memories()).toEqual(["new", "c", "d"]);
});

test("two lists open at once lose nothing of each other, not even when both change the same memory", async () => {
  const { engine, memories } = await device(memoryStorage(), () => "");
  const seen = [memory("tea"), memory("cats")];
  engine.setMemory({ memories: seen });
  engine.setMemory({ memories: [memory("green tea"), memory("cats"), memory("first")] }, seen);
  engine.setMemory({ memories: [memory("black tea"), memory("cats"), memory("second")] }, seen);
  expect([...memories()].sort()).toEqual(["black tea", "cats", "first", "green tea", "second"]);
});

test("a memory that could not be saved goes with the next one", async () => {
  const storage = memoryStorage();
  let broken = false;
  const { engine } = await device({ ...storage, write: async (record) => { if (broken) throw new Error("No connection."); await storage.write(record); } }, () => "");
  engine.setMemory({ memories: [memory("a")] });
  await engine.saved();
  broken = true;
  engine.setMemory({ memories: [memory("a"), memory("b")] });
  await engine.saved();
  broken = false;
  engine.setMemory({ memories: [memory("a"), memory("b"), memory("c")] });
  // Taken back before the one with it is written.
  engine.setMemory({ memories: [memory("a"), memory("b")] });
  await engine.saved();
  expect((await device(storage, () => "")).memories()).toEqual(["a", "b"]);
});

test("a memory whose deletion could not be saved is deleted once it can be, whatever is changed meanwhile", async () => {
  const storage = memoryStorage();
  let broken = false;
  let tell = (_: HeadChange[]) => {};
  const { engine, memories } = await device({
    ...storage, changes: () => new Promise((resolve) => { tell = (changes) => resolve({ changes, heard: true }); }),
    write: async (record) => { if (broken) throw new Error("No connection."); await storage.write(record); },
  }, () => "");
  const stored = async () => (await device(storage, () => "")).engine.state().settings;
  engine.setMemory({ memories: [memory("a"), memory("b")] });
  await engine.saved();
  broken = true;
  engine.setMemory({ memories: [memory("b")] });
  engine.setMemory({ memories: [memory("b"), memory("c")] });
  engine.setInstructions("Be brief.");
  await engine.saved();
  expect([engine.state().history.unsaved, texts((await stored()).memories)]).toEqual([true, ["a", "b"]]);

  // What another device writes meanwhile does not show it again.
  const second = await device(storage, () => "");
  second.engine.setMemory({ memories: [memory("a"), memory("b"), memory("d")] });
  await second.engine.saved();
  tell([{ chat: "account", head: (await storage.heads()).find(({ chat }) => chat === "account") }]);
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(memories()).toEqual(["b", "c", "d"]);

  broken = false;
  await new Promise((resolve) => setTimeout(resolve, 60));
  await engine.saved();
  const { instructions, memories: found } = await stored();
  expect([engine.state().history.unsaved, instructions, texts(found)]).toEqual([undefined, "Be brief.", ["b", "c", "d"]]);
});

test("what another device stored is kept when combining with it fails at first", async () => {
  const storage = memoryStorage();
  let failing = 0;
  const { engine } = await device({ ...storage, write: async (record) => {
    // The first write learns of the other device, and the one after it fails.
    if (failing && failing-- === 1) throw new Error("No connection.");
    await storage.write(record);
  } }, () => "");
  engine.setMemory({ memories: [memory("a"), memory("b")] });
  await engine.saved();
  const second = await device(storage, () => "");
  second.engine.setMemory({ memories: [memory("b"), memory("d")] });
  second.engine.setInstructions("From two.");
  await second.engine.saved();
  failing = 2;
  engine.setMemory({ memories: [memory("a"), memory("b"), memory("c")] });
  await engine.saved();
  expect([failing, engine.state().history.unsaved]).toEqual([0, true]);
  await new Promise((resolve) => setTimeout(resolve, 60));
  await engine.saved();
  const { instructions, memories } = (await device(storage, () => "")).engine.state().settings;
  expect([instructions, texts(memories)]).toEqual(["From two.", ["b", "c", "d"]]);
});

test("a memory deleted on another device stays deleted when the list changes here before that shows", async () => {
  const storage = memoryStorage();
  let tell = (_: HeadChange[]) => {};
  let read = () => {};
  let reading = false;
  const first = await device({
    ...storage, changes: () => new Promise((resolve) => { tell = (changes) => resolve({ changes, heard: true }); }),
    records: async (chats) => {
      if (reading) await new Promise<void>((resolve) => { read = resolve; });
      return storage.records(chats);
    },
  }, () => "");
  first.engine.setMemory({ memories: [memory("a"), memory("b")] });
  await first.send("Hello");
  const second = await device(storage, () => "");
  second.engine.setMemory({ memories: [memory("b")] });
  second.engine.rename(first.engine.state().selectedId, "Renamed");
  await second.engine.saved();

  // The messages of the chat in the same news take a while.
  reading = true;
  const heads = await storage.heads();
  tell(["account", first.engine.state().selectedId].map((chat) => ({ chat, head: heads.find((head) => head.chat === chat) })));
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(first.memories()).toEqual(["a", "b"]);
  first.engine.setMemory({ memories: [memory("a"), memory("b"), memory("c")] });
  reading = false;
  read();
  await first.engine.saved();
  expect((await device(storage, () => "")).memories()).toEqual(["b", "c"]);
});

test("what is changed here while news of another device is read shows at once and stays", async () => {
  const storage = memoryStorage();
  let tell = (_: HeadChange[]) => {};
  let read = () => {};
  let reading = false;
  const first = await device({
    ...storage, changes: () => new Promise((resolve) => { tell = (changes) => resolve({ changes, heard: true }); }),
    records: async (chats) => {
      if (reading) await new Promise<void>((resolve) => { read = resolve; });
      return storage.records(chats);
    },
  }, () => "");
  first.engine.setMemory({ memories: [memory("a"), memory("b")] });
  await first.send("Hello");
  const second = await device(storage, () => "");
  second.engine.setMemory({ memories: [memory("a"), memory("b"), memory("c")] });
  second.engine.rename(first.engine.state().selectedId, "Renamed");
  await second.engine.saved();
  reading = true;
  const heads = await storage.heads();
  tell(["account", first.engine.state().selectedId].map((chat) => ({ chat, head: heads.find((head) => head.chat === chat) })));
  await new Promise((resolve) => setTimeout(resolve, 10));
  first.engine.setMemory({ memories: [memory("b"), memory("d")] });
  first.engine.setInstructions("Be brief.");
  reading = false;
  read();
  await first.engine.saved();
  expect([first.memories(), first.engine.state().settings.instructions]).toEqual([["b", "d", "c"], "Be brief."]);
  expect((await device(storage, () => "")).memories()).toEqual(["b", "d", "c"]);
});

test("an answer about the list changes the entry it was asked about, also when the list changed meanwhile", async () => {
  const answers = async (meanwhile: Memory[]) => {
    let change = () => {};
    const { engine, memories, send } = await device(memoryStorage(), () => { change(); return "CHANGE 2 Lives in Lisbon."; });
    engine.setMemory({ remember: true, memories: [memory("Has a dog."), memory("Lives in Rome."), memory("Writes Rust.")] });
    change = () => engine.setMemory({ memories: meanwhile });
    await send("I moved to Lisbon.");
    return memories();
  };
  expect(await answers([memory("Lives in Rome."), memory("Writes Rust.")])).toEqual(["Lives in Lisbon.", "Writes Rust."]);
  // The user deleted it, and has now said something new.
  expect(await answers([memory("Has a dog."), memory("Writes Rust.")])).toEqual(["Has a dog.", "Writes Rust.", "Lives in Lisbon."]);
});

test("reads only the lines it asked for", () => {
  const list = [memory("Lives in Rome."), memory("Has a dog.")];
  expect(texts(withAnswer(list, "Sure!\nCHANGE 1 Lives in Lisbon.\nADD Has a dog.\nCHANGE 9 Is a pilot.\n  ADD Writes Rust.  ", memory))).toEqual(["Lives in Lisbon.", "Has a dog.", "Writes Rust."]);
  expect(withAnswer(list, `NONE\nADD ${"x".repeat(301)}`, memory) === list).toBe(true);
});
