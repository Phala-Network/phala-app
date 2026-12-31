import { expect, test } from "nsh/test";
import { fakeService } from "./engine/fake-service";
import { type ChatStorage, memoryStorage, memoryValues } from "./engine/storage";
import { activePath, textOf } from "./engine/tree";
import { type Attachment, ChatError, type Turn } from "./engine/types";
import { chatModels } from "./engine/wire";
import { createChatStore } from "./store";

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
const MODELS = chatModels({ data: [{ id: "first" }, { id: "second" }] }).map((model, index) => ({ ...model, acceptsImages: index > 0, takesTools: true }));
const image: Attachment = { type: "image", id: "picture", name: "a.png", dataUrl: "data:image/png;base64,AA==" };

/** The app on one device. The test ends each proof, and the reading of the models. */
async function setup({ kept = memoryStorage(), chats = memoryStorage() }: { kept?: ChatStorage; chats?: ChatStorage } = {}) {
  /** All that was asked of the service, but the proof. */
  const asked: string[] = [];
  const turns: Turn[] = [];
  const proofs: { pass: () => void; fail: (error: ChatError) => void }[] = [];
  const lists: (() => void)[] = [];
  const service = fakeService({ chats, answer: (turn) => { turns.push(turn); return {}; } });
  const noted = <T extends unknown[], R>(name: string, call: (...given: T) => R) => (...given: T) => { asked.push(name); return call(...given); };
  const { transport } = service;
  const store = createChatStore({
    account: "account", device: memoryValues(), online: () => true, model: "first",
    storage: { ...service.storage, write: noted("write", service.storage.write), writeBlob: noted("picture", service.storage.writeBlob) },
    host: { openDevice: async () => kept },
    transport: {
      ...transport,
      start: noted("start", transport.start), transcribe: noted("transcribe", transport.transcribe), check: noted("check", transport.check),
      verify: async (...given) => {
        await new Promise<void>((pass, fail) => { proofs.push({ pass, fail }); });
        await transport.verify(...given);
      },
      listModels: noted("models", async () => { await new Promise<void>((resolve) => { lists.push(resolve); }); return MODELS; }),
      features: noted("features", async () => ({ search: { provider: "Search", perDay: 9 } })),
    },
  });
  await settle();
  const write = (text: string, attachments: readonly Attachment[] = []) => store.unsent.writeDraft((draft) => ({ ...draft, text, attachments }));
  const waiting = () => store.unsent.queue().map(({ text }) => text);
  const shown = () => activePath(store.selected()).filter(({ role }) => role === "user").map((message) => textOf(message));
  const pass = async () => { proofs.at(-1)!.pass(); await settle(); lists.at(-1)?.(); await settle(); };
  const fail = async (error = new ChatError("verification", "Not genuine.")) => { proofs.at(-1)!.fail(error); await settle(); };
  const send = (text: string, attachments?: readonly Attachment[]) => { write(text, attachments); return store.sendDraft(); };
  return { store, asked, turns, proofs, lists, kept, chats, write, waiting, shown, pass, fail, send };
}

test("a message sent during the proof waits here with its picture, and goes once the proof has passed and the models are known", async () => {
  const { store, asked, turns, proofs, lists, waiting, shown, send, write } = await setup();
  store.engine.setSearch(true);
  store.unsent.writeDraft((draft) => ({ ...draft, text: "Later" }));
  expect(send("What is this?", [image])).toBe("proving");
  write("Typed since");
  await settle();
  expect([waiting(), store.unsent.hold(), store.unsent.draft().text]).toEqual([["What is this?"], undefined, "Typed since"]);
  expect([asked, shown()]).toEqual([[], []]);
  proofs[0]!.pass();
  await settle();
  // Proven, but no model is known.
  expect([store.proving(), waiting(), turns.length, asked.sort()]).toEqual([true, ["What is this?"], 0, ["features", "models"]]);
  store.chooseModel("second");
  lists[0]!();
  await settle();
  expect([waiting(), shown(), store.unsent.draft().text]).toEqual([[], ["What is this?"], "Typed since"]);
  expect(turns.map(({ model, search, messages }) => [model, search, messages[0]!.parts.map(({ type }) => type)])).toEqual([["second", true, ["image", "text"]]]);
});

test("a message that has gone is not in the queue again when the app closes right after", async () => {
  const before = await setup();
  before.send("Once");
  await before.store.unsent.flush();
  await before.pass();
  expect(before.turns.length).toBe(1);
  const { waiting } = await setup({ kept: before.kept, chats: before.chats });
  expect(waiting()).toEqual([]);
});

test("messages sent during the proof go in their order, one after the reply to the other", async () => {
  const { turns, shown, send, pass } = await setup();
  send("One");
  send("Two");
  await pass();
  expect([shown(), turns.length]).toEqual([["One", "Two"], 2]);
});

test("after a failed proof nothing goes, also not when the next one passes, until the user sends it", async () => {
  const { store, asked, turns, waiting, send, pass, fail } = await setup();
  send("Private words");
  await fail();
  expect([waiting(), store.unsent.hold(), store.sendDraft(), asked]).toEqual([["Private words"], "unverified", undefined, []]);
  void store.connect();
  await settle();
  expect([waiting(), store.unsent.hold()]).toEqual([["Private words"], "closed"]);
  await pass();
  expect([waiting(), turns.length, asked.includes("write")]).toEqual([["Private words"], 0, false]);
  store.unsent.sendQueued();
  await settle();
  expect([waiting(), turns.length]).toEqual([[], 1]);
});

test("a service that could not be reached lets the message wait for the next proof", async () => {
  const { store, asked, turns, waiting, send, pass, fail } = await setup();
  send("Hi");
  await fail(new ChatError("network", "No answer."));
  expect([waiting(), store.unsent.hold(), asked]).toEqual([["Hi"], undefined, []]);
  void store.connect();
  await settle();
  await pass();
  expect([waiting(), turns.length]).toEqual([[], 1]);
});

test("what the user takes back or is changing does not go when the proof passes", async () => {
  const { store, turns, waiting, send, pass } = await setup();
  send("Away");
  send("Changed");
  const [first, second] = store.unsent.queue();
  store.unsent.removeQueued(first!.id);
  store.unsent.editing.set(second!.id);
  await pass();
  expect([waiting(), turns.length]).toEqual([["Changed"], 0]);
  store.unsent.changeQueued(second!.id, "Better");
  store.unsent.editing.set(undefined);
  await settle();
  expect(turns.map(({ messages }) => messages.map((message) => textOf(message)))).toEqual([["Better"]]);
});

test("a message that waits for the proof is there after a reload, and goes only when the user sends it", async () => {
  const before = await setup();
  before.send("Hi", [image]);
  await before.store.unsent.flush();
  const { store, turns, waiting, send, pass } = await setup({ kept: before.kept });
  expect([waiting(), store.unsent.queue()[0]!.attachments, store.unsent.hold()]).toEqual([["Hi"], [image], "closed"]);
  await pass();
  expect([waiting(), turns.length]).toEqual([["Hi"], 0]);
  // The model that is chosen reads no pictures.
  expect(store.unsent.hold()).toBe("images");
  store.chooseModel("second");
  store.unsent.sendQueued();
  await settle();
  expect([waiting(), turns.length]).toEqual([[], 1]);
  expect(send("More")).toBe("sent");
});

test("a message sent before those from last time are read goes alone", async () => {
  const before = await setup();
  before.send("Old");
  await before.store.unsent.flush();
  let read = () => {};
  const slow = { ...before.kept, heads: async () => { await new Promise<void>((resolve) => { read = resolve; }); return before.kept.heads(); } };
  const { store, turns, waiting, send, fail } = await setup({ kept: slow });
  send("New");
  read();
  await settle();
  expect(waiting()).toEqual(["New", "Old"]);
  await fail();
  expect([store.unsent.hold(), turns.length]).toEqual(["unverified", 0]);
});

test("a message waiting in a new chat stays there when the user leaves it", async () => {
  const chats = memoryStorage();
  const earlier = await setup({ chats });
  await earlier.pass();
  earlier.send("Hi");
  await settle();
  const { id } = earlier.store.selected();
  const { store, turns, waiting, shown, send, pass } = await setup({ chats });
  store.engine.create();
  send("In a new chat");
  store.engine.select(id);
  await pass();
  expect([turns.length, waiting(), shown()]).toEqual([0, [], ["Hi"]]);
  store.engine.create();
  expect([waiting(), store.unsent.hold()]).toEqual([["In a new chat"], "closed"]);
});

test("a message to a chat from before goes to it, whichever chat is open once the proof passes", async () => {
  const chats = memoryStorage();
  const earlier = await setup({ chats });
  await earlier.pass();
  earlier.send("Hi");
  await settle();
  const { id } = earlier.store.selected();
  const { store, turns, waiting, shown, send, pass } = await setup({ chats });
  store.engine.select(id);
  await settle();
  send("And then?");
  store.engine.create();
  await pass();
  expect([turns.map(({ store: stored }) => stored?.chat), waiting(), shown()]).toEqual([[id], [], []]);
});
