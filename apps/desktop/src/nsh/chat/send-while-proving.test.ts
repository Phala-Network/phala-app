import { mount } from "nsh";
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
async function setup({ kept = memoryStorage(), chats = memoryStorage(), answers = true, computer = false }: { kept?: ChatStorage; chats?: ChatStorage; /** Else the test ends each reply. */ answers?: boolean; computer?: boolean } = {}) {
  /** All that was asked of the service, but the proof. */
  const asked: string[] = [];
  const turns: Turn[] = [];
  const proofs: { pass: () => void; fail: (error: ChatError) => void }[] = [];
  const lists: (() => void)[] = [];
  const service = fakeService({ chats, answer: answers ? (turn) => { turns.push(turn); return {}; } : undefined });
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
      features: noted("features", async () => ({ search: { provider: "Search", perDay: 9 }, ...(computer && { workspace: { maxFiles: 2, maxFileBytes: 1000 } }) })),
    },
  });
  await settle();
  const write = (text: string, attachments: readonly Attachment[] = []) => store.unsent.writeDraft((draft) => ({ ...draft, text, attachments }));
  const waiting = () => store.unsent.queue().map(({ text }) => text);
  const going = () => store.unsent.departing(store.selected().id).map((message) => textOf(message));
  const shown = () => activePath(store.selected()).filter(({ role }) => role === "user").map((message) => textOf(message));
  const pass = async () => { proofs.at(-1)!.pass(); await settle(); lists.at(-1)?.(); await settle(); };
  const fail = async (error = new ChatError("verification", "Not genuine.")) => { proofs.at(-1)!.fail(error); await settle(); };
  const send = (text: string, attachments?: readonly Attachment[]) => { write(text, attachments); return store.sendDraft(); };
  return { store, service, asked, turns, proofs, lists, kept, chats, write, waiting, going, shown, pass, fail, send };
}

test("a queued picture keeps its own model even when it is no longer listed", async () => {
  const { store, pass } = await setup();
  await pass();
  expect(store.unreadable([image])).toBe(true);
  expect(store.unreadable([image], "unlisted")).toBe(false);
});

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

test("only the message that was sent may go: one from before a reload stays when that is taken back, or moved behind it", async () => {
  for (const change of ["remove", "move"]) {
    const before = await setup();
    before.send("Old");
    await before.store.unsent.flush();
    const { store, turns, waiting, shown, send, pass } = await setup({ kept: before.kept });
    send("New");
    const [sent, old] = store.unsent.queue();
    if (change === "remove") store.unsent.removeQueued(sent!.id);
    else {
      store.unsent.moveQueued(old!.id, -1);
      expect(waiting()).toEqual(["Old", "New"]);
    }
    expect(store.unsent.hold()).toBe(change === "remove" ? "closed" : undefined);
    await pass();
    expect([shown(), turns.length]).toEqual(change === "remove" ? [[], 0] : [["New", "Old"], 2]);
    if (change === "remove") expect(waiting()).toEqual(["Old"]);
  }
});

test("a message taken back during the proof leaves nothing that sends another one after Stop", async () => {
  const { store, service, waiting, send, pass } = await setup({ answers: false });
  await pass();
  send("One");
  await settle();
  service.requests[0]!.end();
  await settle();
  void store.connect();
  await settle();
  expect(send("Away")).toBe("proving");
  store.unsent.removeQueued(store.unsent.queue()[0]!.id);
  await pass();
  expect(send("Two")).toBe("sent");
  await settle();
  expect(send("Three")).toBe("queued");
  store.engine.stop();
  await settle();
  expect([waiting(), store.unsent.hold(), service.requests.length]).toEqual([["Three"], "stopped", 2]);
});

test("Stop also holds what was sent during the proof behind the message before it", async () => {
  const { store, service, waiting, send, pass } = await setup({ answers: false });
  send("One");
  send("Two");
  await pass();
  store.engine.stop();
  await settle();
  expect([waiting(), store.unsent.hold(), service.requests.length]).toEqual([["Two"], "stopped", 1]);
});

test("a message that waits for its file stays in the field once the proof has failed, also when the next one passes", async () => {
  const { store, turns, pass, fail } = await setup();
  store.unsent.writeDraft((draft) => ({ ...draft, text: "Sum it up", reading: [{ id: "file", name: "a.txt", cancel: () => {} }] }));
  expect(store.sendDraft()).toBe("waits");
  await fail();
  expect(store.unsent.draft().goesTo).toBe(undefined);
  void store.connect();
  await settle();
  await pass();
  const file: Attachment = { type: "file", id: "file", name: "a.txt", mediaType: "text/plain", size: 4, text: "File" };
  store.unsent.writeReading("file", (draft) => ({ ...draft, reading: [], attachments: [file] }));
  await settle();
  expect([turns.length, store.unsent.draft().text, store.unsent.draft().attachments.length]).toEqual([0, "Sum it up", 1]);
});

test("a message waiting in a chat that goes into the bin does not go when the chat is restored", async () => {
  const chats = memoryStorage();
  const earlier = await setup({ chats });
  await earlier.pass();
  earlier.send("Hi");
  await settle();
  const { id } = earlier.store.selected();
  const { store, turns, waiting, send, pass } = await setup({ chats });
  store.engine.select(id);
  await settle();
  send("And then?");
  await store.engine.bin(id);
  await pass();
  await store.engine.restore(id);
  store.engine.select(id);
  await settle();
  expect([turns.length, waiting(), store.unsent.hold()]).toEqual([0, ["And then?"], "closed"]);
});

/** A device whose writes wait once it is told to hold them. What was written is there, as when the app closes then. */
function slowDevice() {
  const base = memoryStorage();
  let done: (() => void) | undefined;
  let wait: Promise<void> | undefined;
  return {
    kept: { ...base, write: async (...given: Parameters<ChatStorage["write"]>) => { await base.write(...given); await wait; } },
    /** As it is now, for the next start of the app. */
    base,
    hold: () => { wait = new Promise((resolve) => { done = resolve; }); },
    release: async () => { wait = undefined; done?.(); await settle(); },
  };
}

/** A message sent during the proof that is noted as on its way, and not sent yet. */
async function noted() {
  const device = slowDevice();
  const app = await setup({ kept: device.kept });
  app.send("On its way", [image]);
  app.store.chooseModel("second");
  await app.store.unsent.flush();
  device.hold();
  await app.pass();
  // It is shown as sent at once.
  expect([app.turns.length, app.asked.includes("write"), app.waiting(), app.going(), app.store.messages().map((message) => textOf(message))]).toEqual([0, false, [], ["On its way"], ["On its way"]]);
  return { ...app, ...device };
}

test("closing between the note and the request keeps the message separate until the user takes it back", async () => {
  const { base, chats, turns } = await noted();
  const { store, waiting, turns: later, pass } = await setup({ kept: base, chats });
  await pass();
  const [message] = store.unsent.pending();
  if (!message) throw new Error("Missing send");
  expect([store.unsent.draft().text, message.text, message.missing]).toEqual(["", "On its way", true]);
  await store.unsent.takeBack(message.id);
  expect([store.unsent.draft().text, store.unsent.draft().attachments.length, waiting(), later.length, turns.length]).toEqual(["On its way", 1, [], 0, 0]);
});

test("closing while the first question waits for the computer keeps it, the queue and the draft", async () => {
  const chats = memoryStorage();
  const slow: ChatStorage = {
    ...chats,
    async write(record) {
      if (record.data.includes('"kind":"computer"')) await new Promise<void>(() => {});
      return chats.write(record);
    },
  };
  let opening: ReturnType<typeof setup> | undefined;
  const close = mount(() => {
    opening = setup({ computer: true, chats: slow });
    return null;
  });
  if (!opening) throw new Error("The page did not open.");
  const before = await opening;
  await before.pass();
  expect(before.send("First")).toBe("sent");
  await settle();
  expect([before.shown(), before.asked.includes("start")]).toEqual([["First"], false]);
  expect(before.send("Second")).toBe("queued");
  before.write("Third");
  close();
  await before.store.unsent.flush();

  const next = await setup({ kept: before.kept, chats });
  await next.pass();
  const { unsent } = next.store;
  expect(unsent.pending().map(({ text, missing }) => [text, missing])).toEqual([["First", true]]);
  expect([next.waiting(), unsent.hold(), unsent.draft().text]).toEqual([["Second"], "closed", "Third"]);
  expect([before.turns.length, next.turns.length]).toEqual([0, 0]);
});

test("a message goes nowhere when it is taken back, changed or its new chat is left while it is noted, and is kept as it then is", async () => {
  const cases: [(app: Awaited<ReturnType<typeof noted>>) => void, string[]][] = [
    [({ store }) => store.unsent.removeQueued(store.unsent.departing(store.selected().id)[0]!.id), []],
    [({ store }) => store.unsent.editing.set(store.unsent.departing(store.selected().id)[0]!.id), ["On its way"]],
    [({ store }) => { store.engine.create({ temporary: true }); }, ["On its way"]],
  ];
  for (const [change, left] of cases) {
    const app = await noted();
    change(app);
    await app.release();
    expect([app.turns.length, app.asked.includes("write")]).toEqual([0, false]);
    await app.store.unsent.flush();
    const next = await setup({ kept: app.base, chats: app.chats });
    expect([next.waiting(), next.store.unsent.draft().text]).toEqual([left, ""]);
  }
});

test("a message goes nowhere when the proof is lost while it is noted, and waits for the user", async () => {
  const { store, asked, turns, waiting, fail, pass, release } = await noted();
  void store.connect();
  await settle();
  await release();
  expect([turns.length, waiting()]).toEqual([0, ["On its way"]]);
  await fail();
  expect([store.unsent.hold(), asked.includes("write"), asked.includes("start")]).toEqual(["unverified", false, false]);
  void store.connect();
  await settle();
  await pass();
  expect([turns.length, waiting(), store.unsent.hold()]).toEqual([0, ["On its way"], "closed"]);
});

test("a message sent while the first of a new chat is noted goes after it, in the same chat", async () => {
  const { store, turns, waiting, going, shown, send, release } = await noted();
  expect(send("Second")).toBe("proving");
  expect([turns.length, going(), waiting()]).toEqual([0, ["On its way"], ["Second"]]);
  await release();
  expect([shown(), turns.length, waiting()]).toEqual([["On its way", "Second"], 2, []]);
  expect(store.unsent.any()).toBe(false);
});

test("a message sent while the open chat is still being read waits for the rest of it, and goes below that", async () => {
  const chats = memoryStorage();
  const earlier = await setup({ chats });
  await earlier.pass();
  earlier.send("Hi");
  await settle();
  const { id } = earlier.store.selected();
  let read = () => {};
  const rest = new Promise<void>((resolve) => { read = resolve; });
  const slow: ChatStorage = { ...chats, changes: () => new Promise(() => {}), records: async (ids, known, here) => { if (!here) await rest; return chats.records(ids, known); } };
  const { store, turns, waiting, shown, send, pass } = await setup({ chats: slow });
  store.engine.select(id);
  await pass();
  expect([store.selected().behind, store.ready(), store.proving(), store.takesMessage()]).toEqual([true, false, false, true]);
  expect(send("And then?")).toBe("proving");
  await settle();
  expect([waiting(), turns.length]).toEqual([["And then?"], 0]);
  read();
  await settle();
  expect([waiting(), shown(), turns.length]).toEqual([[], ["Hi", "And then?"], 1]);
});
