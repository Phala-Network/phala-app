// Nothing that was read in part counts as whole: docs/client-architecture.md, "Whole or not at all".
import { expect, test } from "nsh/test";
import { createChatEngine } from "./engine";
import { idleService } from "./fake-service";
import { type ChatStorage, type HeadChange, memoryStorage, memoryValues } from "./storage";
import { decodeMessage, encode, recordsOf } from "./stored";
import { textOf } from "./tree";
import { ChatError, type Conversation, type Message, type MessagePart } from "./types";
import { offered } from "./trial";

// Each of them still works for when it is offered again.
for (const way of Object.keys(offered) as (keyof typeof offered)[]) offered[way] = true;

const user = (id: string, parentId: string | null, ...parts: MessagePart[]): Message => ({ role: "user", id, parentId, createdAt: Number(id.slice(1)), parts: [...parts, { type: "text", text: `Text ${id}` }] });
const chat = (id: string, messages: Message[]): Conversation => ({ id, title: id.toUpperCase(), createdAt: 1, updatedAt: 1, chosen: {}, messages });
const newer = JSON.stringify({ version: 2, value: { anything: true } });
const pause = () => new Promise((resolve) => setTimeout(resolve, 10));

/** An engine on a storage that tells it of a change whenever the test does. */
async function open(storage: ChatStorage, chats: Conversation[]) {
  for (const one of chats) for (const record of recordsOf(one)) await storage.write(record);
  const news: HeadChange[][] = [];
  let wake = () => {};
  const engine = createChatEngine({
    transport: idleService(), account: "account", device: memoryValues(), onChange: () => {}, retryDelay: () => 5,
    storage: { ...storage, async changes() { while (!news.length) await new Promise<void>((resolve) => { wake = resolve; }); return { changes: news.shift()!, heard: true }; } },
  });
  await Promise.all([engine.verify(), engine.load()]);
  return {
    engine, now: (id: string) => engine.state().conversations.find((one) => one.id === id)!,
    tell: async (...ids: string[]) => { const heads = await storage.heads(); news.push(ids.map((id) => ({ chat: id, head: heads.find(({ chat }) => chat === id) }))); wake(); await pause(); },
  };
}

test("a record of version 1 without its form is refused, so erasing beside it deletes nothing", async () => {
  for (const broken of [{ id: "m1", parts: [] }, { role: "user", id: "other", parentId: null, createdAt: 1, parts: [] }, { role: "user", id: "m1", parentId: null, createdAt: 1 }]) {
    const storage = memoryStorage();
    const { engine, now } = await open(storage, [chat("a", [user("m1", null), user("m2", "m1")])]);
    engine.select("a");
    await engine.readAll(["a"]);
    await storage.write({ chat: "a", id: "m1", revision: 2, data: encode(broken) });
    await expect(engine.erase("m2", false)).rejects.toThrow();
    await engine.saved();
    expect([(await storage.records(["a"])).length, textOf(decodeMessage((await storage.record("a", "m2"))!.data)), Boolean(now("a"))]).toEqual([3, "Text m2", true]);
    engine.dispose();
  }
});

test("a message of a kind that a later version adds keeps the chat from going with the last one that shows", async () => {
  const storage = memoryStorage();
  const { engine } = await open(storage, [chat("a", [user("m1", null)])]);
  await storage.write({ chat: "a", id: "m2", revision: 1, data: encode({ role: "note", id: "m2", parentId: "m1", createdAt: 2, parts: [] }) });
  engine.select("a");
  await engine.readAll(["a"]);
  await engine.erase("m1", false);
  await engine.saved();
  expect((await storage.records(["a"])).map(({ id }) => id).sort()).toEqual(["a", "m1", "m2"]);
  engine.dispose();
});

test("an erasure that could not be taken over whole is not noted as known, so a later change does not bring the text back", async () => {
  const storage = memoryStorage();
  let missing = true;
  const { engine, now, tell } = await open({ ...storage, readBlob: async (chat, id) => id === "late" && missing ? undefined : storage.readBlob(chat, id) }, [chat("a", [user("m1", null), user("m2", "m1")])]);
  engine.select("a");
  await engine.readAll(["a"]);
  // Another device erases a message, and adds one whose picture cannot be read yet.
  await storage.writeBlob("a", "late", "data:image/png;base64,AA==");
  await storage.erase("a", { state: 0, images: [], compactions: [], messages: [{ chat: "a", id: "m2", revision: 2, data: encode({ role: "user", id: "m2", parentId: "m1", createdAt: 2, erased: true }) }] });
  for (const record of recordsOf(chat("a", [user("m3", "m2", { type: "image", id: "late", name: "a.png", dataUrl: "" })])).slice(0, 1)) await storage.write(record);
  await tell("a");
  engine.rename("a", "Renamed");
  await engine.saved();
  const erased = (await storage.record("a", "m2"))!;
  expect([erased.revision, decodeMessage(erased.data).erased]).toEqual([2, true]);
  missing = false;
  await engine.readRest("a");
  await pause();
  expect(now("a").messages.map((message) => message.erased ? "erased" : textOf(message))).toEqual(["Text m1", "erased", "Text m3"]);
  engine.dispose();
});

test("what is done to all chats leaves alone what this version cannot tell from a project or a computer, and says that something is left", async () => {
  for (const task of ["removeAll", "binAll", "emptyBin"] as const) {
    const storage = memoryStorage();
    await storage.write({ chat: "later", id: "later", revision: 1, data: JSON.stringify({ version: 2, value: { kind: "project", name: "Sea" } }) });
    await storage.write({ chat: "kind", id: "kind", revision: 1, data: encode({ kind: "later" }) });
    const { engine } = await open(storage, [chat("a", [user("m1", null)])]);
    if (task === "emptyBin") for (const id of ["a", "later", "kind"]) await storage.bin(id);
    const again = task === "emptyBin" ? await open(storage, []) : undefined;
    const done = await (again?.engine ?? engine)[task]();
    const left = (await storage.heads()).filter(({ binnedUntil }) => task !== "binAll" || !binnedUntil).map(({ chat }) => chat).sort();
    expect([task, done, left]).toEqual([task, "unknown", ["kind", "later"]]);
    engine.dispose();
    again?.engine.dispose();
  }
});

test("an open chat of which something newer cannot be read does not go on as if it were whole", async () => {
  for (const part of ["head", "message"] as const) {
    const storage = memoryStorage();
    const { engine, now, tell } = await open(storage, [chat("a", [user("m1", null)]), chat("b", [user("m1", null)])]);
    engine.select("a");
    await engine.readAll();
    await storage.write(part === "head" ? { chat: "a", id: "a", revision: 2, data: newer } : { chat: "a", id: "m2", revision: 1, data: newer });
    await tell("a");
    // What is there stays in view.
    expect([part, now("a").behind, now("a").messages.length, engine.send({ text: "x" }, "m"), now("b").messages.length]).toEqual([part, "newer", 1, false, 1]);
    // Trying again reads the head too, and a form that can be read ends it.
    await engine.readRest("a");
    expect(now("a").behind).toBe("newer");
    const [message, head] = recordsOf(chat("a", [user("m2", "m1")]));
    await storage.write(part === "head" ? { ...head!, revision: 3 } : { ...message!, revision: 2 });
    await engine.readRest("a");
    expect([part, now("a").behind, now("a").messages.map(textOf)]).toEqual([part, undefined, part === "head" ? ["Text m1"] : ["Text m1", "Text m2"]]);
    engine.dispose();
  }
});

test("what is newer and could not be fetched is fetched later, and until then nothing is sent on top of the old", async () => {
  const storage = memoryStorage();
  let up = true;
  const { engine, now, tell } = await open({ ...storage, records: async (...asked) => { if (!up) throw new ChatError("network", "None."); return storage.records(...asked); } }, [chat("a", [user("m1", null)])]);
  engine.select("a");
  await engine.readAll();
  await storage.write(recordsOf(chat("a", [user("m2", "m1")]))[0]!);
  up = false;
  await tell("a");
  expect([now("a").messages.length, now("a").behind, engine.send({ text: "x" }, "m")]).toEqual([1, true, false]);
  up = true;
  await pause();
  await pause();
  expect([now("a").messages.map(textOf), now("a").behind]).toEqual([["Text m1", "Text m2"], undefined]);
  engine.dispose();
});

test("a chat is neither shared nor copied from text that is behind what is stored", async () => {
  const storage = memoryStorage();
  let up = true;
  const { engine, now, tell } = await open({ ...storage, readBlob: async (chat, id) => { if (!up) throw new ChatError("network", "None."); return storage.readBlob(chat, id); } }, [chat("a", [user("m1", null), user("m2", "m1")])]);
  engine.select("a");
  await engine.readAll();
  // Its picture cannot be fetched now.
  await storage.writeBlob("a", "late", "data:image/png;base64,AA==");
  await storage.write(recordsOf(chat("a", [user("m3", "m1", { type: "image", id: "late", name: "a.png", dataUrl: "" })]))[0]!);
  await storage.erase("a", { state: 0, images: [], compactions: [], messages: [{ chat: "a", id: "m2", revision: 2, data: encode({ role: "user", id: "m2", parentId: "m1", createdAt: 2, erased: true }) }] });
  up = false;
  await expect(engine.refresh("a")).rejects.toThrow();
  await tell("a");
  expect([now("a").behind, now("a").messages.map(textOf)]).toEqual([true, ["Text m1", ""]]);
  engine.branch("m1", "Copy");
  expect(engine.state().conversations.some(({ title }) => title === "Copy")).toBe(false);
  up = true;
  await engine.refresh("a");
  expect(now("a").messages.map((message) => message.erased ?? false)).toEqual([false, true, false]);
  engine.dispose();
});

test("the number of a chat changes on the screen only with all that it stands for, so a question is never about something that did not show", async () => {
  const storage = memoryStorage();
  let state = 1;
  let wait: Promise<void> | undefined;
  const { engine, now, tell } = await open({
    ...storage, heads: async () => (await storage.heads()).map((head) => ({ ...head, state })),
    records: async (...asked) => { await wait; return storage.records(...asked); },
  }, [chat("a", [user("m1", null)])]);
  engine.select("a");
  await engine.readAll();
  expect([engine.askedMessage("m1").state, now("a").messages.length]).toEqual([1, 1]);
  // Another device writes on, and only the list tells of it so far.
  await storage.write(recordsOf(chat("a", [user("m2", "m1")]))[0]!);
  let go = () => {};
  wait = new Promise((resolve) => { go = resolve; });
  state = 2;
  await tell("a");
  expect([engine.askedMessage("m1").state, now("a").messages.length]).toEqual([1, 1]);
  go();
  await pause();
  expect([engine.askedMessage("m1").state, now("a").messages.length]).toEqual([2, 2]);
  engine.dispose();
});
