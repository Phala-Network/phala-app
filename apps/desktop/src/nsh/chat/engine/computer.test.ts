import { expect, test } from "nsh/test";
import { utf8 } from "../service/bytes";
import { uploadNames } from "./computer";
import { createChatEngine } from "./engine";
import { fakeService } from "./fake-service";
import { type ChatStorage, memoryStorage, memoryValues } from "./storage";
import { decode, encode } from "./stored";
import { activePath } from "./tree";
import { type Attachment, ChatError, type FilePart, type Turn } from "./types";

const document = (id: string, name: string, text: string, size = text.length): FilePart => ({ type: "file", id, name, mediaType: "", size, text });
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

const OFFER = { maxFileBytes: 1000, maxFiles: 2 };

/** What was sent for each run, and how. */
type Sent = Map<string, Map<string, string>>;
const withFiles = (storage: ChatStorage, sent: Sent = new Map(), line: () => Promise<void> = async () => {}): ChatStorage => ({
  ...storage,
  async sendRunFile(run, _computer, { id, data }, signal) {
    await line();
    signal.throwIfAborted();
    sent.set(run, (sent.get(run) ?? new Map()).set(id, new TextDecoder().decode(data)));
  },
});

async function device(storage: ChatStorage) {
  const turns: Turn[] = [];
  const originals = new Map([["pdf", utf8("%PDF")]]);
  const { transport, cancelled } = fakeService({ chats: storage, answer: (turn) => { turns.push(turn); return {}; } });
  const engine = createChatEngine({
    transport, storage, account: "account", device: memoryValues(), onChange: () => {}, retryDelay: () => 10,
    searches: () => true, computerFor: (model) => model === "m" ? OFFER : undefined, originalOf: (id) => originals.get(id),
  });
  await Promise.all([engine.verify(), engine.load()]);
  await settle();
  // As the app does once it knows that there are computers.
  await engine.makeComputer();
  const ask = (text: string, attachments: Attachment[] = [], model = "m") => engine.send({ text, attachments }, model);
  const send = async (...question: Parameters<typeof ask>) => {
    ask(...question);
    await settle();
    await engine.saved();
    return turns.at(-1)!;
  };
  return { engine, ask, send, turns, cancelled };
}

test("every stored chat has the computer until the user turns it off, on every device", async () => {
  const storage = memoryStorage();
  const { engine, send } = await device(storage);
  const first = await send("One");
  expect([first.computer?.files, first.search]).toEqual([[], undefined]);
  // Another model cannot use it.
  expect((await send("Two", [], "small")).computer).toBe(undefined);
  engine.setSearch(true);
  const third = await send("Three");
  expect([third.computer?.chat === first.computer!.chat, third.search]).toEqual([true, true]);
  engine.create({ temporary: true });
  expect((await send("Four")).computer).toBe(undefined);

  engine.create();
  engine.setComputer(false);
  expect((await send("Five")).computer).toBe(undefined);
  const other = await device(storage);
  expect((await other.send("Six")).computer).toBe(undefined);
  other.engine.setComputer(true);
  expect((await other.send("Seven")).computer?.chat).toBe(first.computer!.chat);
  expect(other.engine.state().settings.computer).toBe(undefined);
});

test("a chat in which the user turned the computer off has none, from its first question on and after a reload, and others keep it", async () => {
  const storage = memoryStorage();
  const { engine, send } = await device(storage);
  const old = engine.state().selectedId;
  expect(Boolean((await send("One")).computer)).toBe(true);
  engine.create();
  engine.setChatComputer(false);
  const { selectedId } = engine.state();
  expect([(await send("First")).computer, (await send("Later")).computer]).toEqual([undefined, undefined]);
  const again = await device(storage);
  again.engine.select(selectedId);
  await settle();
  expect((await again.send("After a reload")).computer).toBe(undefined);
  // A copy of the chat goes on as it was.
  again.engine.branch(activePath(again.engine.state().conversations.find(({ id }) => id === selectedId)!).at(-1)!.id, "Copy");
  expect((await again.send("In the copy")).computer).toBe(undefined);
  again.engine.select(old);
  await settle();
  expect(Boolean((await again.send("In the old one")).computer)).toBe(true);
  again.engine.create();
  expect(Boolean((await again.send("In a new one")).computer)).toBe(true);
  again.engine.select(selectedId);
  await settle();
  again.engine.setChatComputer(true);
  expect(Boolean((await again.send("On again")).computer)).toBe(true);
  // The setting for all chats counts before that of one.
  again.engine.setComputer(false);
  again.engine.setChatComputer(true);
  expect((await again.send("Off for all")).computer).toBe(undefined);
});

test("only the documents of a question go with it, for its run alone, as they were attached", async () => {
  const sent: Sent = new Map();
  const { engine, send } = await device(withFiles(memoryStorage(), sent));
  const picture = { type: "image", id: "i", name: "i.png", dataUrl: "data:image/png;base64,AA==" } as const;
  const first = await send("And these", [picture, document("pdf", "a.pdf", "its text", 900), document("old", "../b.pdf", "text of b", 900), document("c", "c.csv", "1")]);
  // Two at most.
  expect(first.computer!.files).toEqual([{ id: "pdf", name: "a.pdf" }, { id: "old", name: ".._b.pdf.txt" }]);
  expect([...sent.get(first.id)!]).toEqual([["pdf", "%PDF"], ["old", "text of b"]]);
  const second = await send("Go on");
  expect([second.computer!.files, sent.size]).toEqual([[], 1]);
  // Written again, the same question brings them again.
  engine.retry(engine.state().conversations[0]!.messages.find((message) => message.role === "assistant")!.id, "m");
  await settle();
  expect([...sent.values()].map(({ size }) => size)).toEqual([2, 2]);
  engine.create();
  expect((await send("Large", [document("large", "l", "x".repeat(1001))])).computer!.files).toEqual([]);
});

test("a reply that used the web goes on without the computer", async () => {
  const storage = memoryStorage();
  const service = fakeService({ chats: storage });
  const engine = createChatEngine({ transport: service.transport, storage, account: "account", device: memoryValues(), onChange: () => {}, retryDelay: () => 10, searches: () => true, computerFor: () => OFFER });
  await Promise.all([engine.verify(), engine.load()]);
  await engine.makeComputer();
  engine.setSearch(true);
  const hasComputer = [];
  for (const used of [false, true]) {
    engine.send({ text: "One" }, "m");
    await settle();
    const run = service.requests.at(-1)!;
    if (used) run.push({ type: "search", query: "tides" });
    run.push({ type: "text", text: "Half" });
    run.end("interrupted");
    await settle();
    engine.resume(activePath(engine.state().conversations.find(({ id }) => id === engine.state().selectedId)!).at(-1)!.id);
    await settle();
    hasComputer.push(...[run, service.requests.at(-1)!].map(({ turn }) => Boolean(turn.computer)));
    service.requests.at(-1)!.end();
    await settle();
  }
  expect(hasComputer).toEqual([true, true, true, false]);
  engine.dispose();
});

test("a question asked before the settings are read waits for them, and has the computer unless they say that it is off", async () => {
  for (const computer of [undefined, false] as const) {
    const storage = memoryStorage();
    await storage.write({ chat: "account", id: "account", revision: 1, data: encode({ instructions: "", computer }) });
    const turns: Turn[] = [];
    const { transport } = fakeService({ chats: storage, answer: (turn) => { turns.push(turn); return {}; } });
    const engine = createChatEngine({ transport, storage, account: "account", device: memoryValues(), onChange: () => {}, computerFor: () => OFFER });
    await engine.verify();
    engine.send({ text: "One" }, "m");
    await settle();
    expect(turns).toEqual([]);
    await engine.load();
    await settle();
    expect(turns.map((turn) => Boolean(turn.computer))).toEqual([computer !== false]);
    expect((await storage.heads()).some(({ data }) => data.includes('"kind":"computer"'))).toBe(computer !== false);
  }
});

test("a question does not wait for the service where this device has it that the computer is off", async () => {
  const storage = memoryStorage();
  await storage.write({ chat: "account", id: "account", revision: 1, data: encode({ instructions: "", computer: false }) });
  // The service does not answer what the settings are now.
  const silent: ChatStorage = { ...storage, record: (chat, id) => id === "account" ? new Promise(() => {}) : storage.record(chat, id) };
  const turns: Turn[] = [];
  const { transport } = fakeService({ chats: silent, answer: (turn) => { turns.push(turn); return {}; } });
  const engine = createChatEngine({ transport, storage: silent, account: "account", device: memoryValues(), onChange: () => {}, computerFor: () => OFFER });
  await Promise.all([engine.verify(), engine.load()]);
  await settle();
  engine.send({ text: "One" }, "m");
  await settle();
  expect([engine.state().history.settingsHeard, turns.map(({ computer }) => computer)]).toEqual([undefined, [undefined]]);
});

test("settings that may have changed elsewhere let no model use the computer", async () => {
  const storage = memoryStorage();
  let reachable = true;
  const reads = async (chat: string, id: string) => { if (!reachable && id === "account") throw new ChatError("network", "No."); return storage.record(chat, id); };
  // A list that waits for changes, and is then lost.
  let lose = () => {};
  const changes = async () => { await new Promise<void>((_, reject) => { lose = () => reject(new ChatError("network", "Lost.")); }); return { changes: [], heard: true }; };
  const { engine, send } = await device({ ...storage, record: reads, changes });
  expect(Boolean((await send("One")).computer)).toBe(true);
  reachable = false;
  lose();
  await settle();
  expect((await send("Two")).computer).toBe(undefined);
  reachable = true;
  lose();
  await settle();
  await settle();
  expect(Boolean((await send("Three")).computer)).toBe(true);

  // Nobody looks, and another device turns it off. What is asked on waking is without it from the first moment.
  engine.rest(true);
  const other = await device(storage);
  other.engine.setComputer(false);
  await other.engine.saved();
  engine.rest(false);
  expect((await send("Four")).computer).toBe(undefined);
  await settle();
  expect([engine.state().settings.computer, Boolean((await send("Five")).computer)]).toEqual([false, false]);
});

test("off counts at once, also while a file is on its way", async () => {
  let arrive = () => {};
  const sent: Sent = new Map();
  const { engine, ask, turns } = await device(withFiles(memoryStorage(), sent, () => new Promise((resolve) => { arrive = resolve; })));
  ask("One", [document("a", "a", "a"), document("b", "b", "b")]);
  await settle();
  engine.setComputer(false);
  arrive();
  await settle();
  // The question goes, and no file does.
  expect([turns.map(({ computer }) => computer), [...sent.values()].map(({ size }) => size)]).toEqual([[undefined], []]);
});

test("a question that is stopped while its file is on its way starts nothing, and the service is told", async () => {
  let arrive = () => {};
  const sent: Sent = new Map();
  const { engine, ask, turns, cancelled, send } = await device(withFiles(memoryStorage(), sent, () => new Promise((resolve) => { arrive = resolve; })));
  ask("One", [document("a", "a", "a")]);
  await settle();
  const reply = engine.state().conversations[0]!.messages.at(-1)!;
  engine.stop();
  arrive();
  await settle();
  // The service then removes what it has of the run, and takes no more.
  expect([turns.length, sent.size, cancelled]).toEqual([0, 0, [reply.role === "assistant" && reply.run.id]]);
  // Another chat does not wait for a slow file.
  ask("Two", [document("b", "b", "b")]);
  engine.create();
  expect((await send("Other")).messages.at(-1)!.parts).toEqual([{ type: "text", text: "Other" }]);
});

test("a file that cannot be sent keeps no question from its answer", async () => {
  const { send } = await device(withFiles(memoryStorage(), new Map(), async () => { throw new ChatError("tooLarge", "Full."); }));
  expect((await send("One", [document("a", "a", "a")])).computer).toBe(undefined);
  expect(Boolean((await send("Two")).computer)).toBe(true);
});

test("every device uses the same computer, and what the service wrote about it stays", async () => {
  const storage = memoryStorage();
  const first = await device(storage);
  const { chat } = (await first.send("One")).computer!;
  const saved = { kind: "computer", files: { pieces: ["p"], size: 7, savedAt: 9 } };
  await storage.write({ chat, id: chat, revision: 2, data: encode(saved) });
  await first.send("Two");
  expect(decode((await storage.record(chat, chat))!.data)).toEqual(saved);
  const later = await device(storage);
  expect([later.engine.state().computer, (await later.send("Three")).computer!.chat]).toEqual([{ files: { size: 7, savedAt: 9 } }, chat]);
  await later.engine.removeComputer();
  expect([later.engine.state().computer, (await storage.heads()).filter(({ data }) => data.includes('"kind"')).length]).toEqual([undefined, 0]);
  // A new one is made while the next question waits.
  const four = await later.send("Four");
  expect([Boolean(four.computer), four.computer!.chat === chat]).toEqual([true, false]);
  const { computer } = await later.send("Five");
  expect([Boolean(computer), computer!.chat === four.computer!.chat]).toEqual([true, true]);
});

test("a deleted message takes the file it gave along, and a copy of the chat does not name it", async () => {
  const storage = memoryStorage();
  const { transport, requests } = fakeService({ chats: storage });
  const engine = createChatEngine({ transport, storage, account: "account", device: memoryValues(), onChange: () => {} });
  await Promise.all([engine.verify(), engine.load()]);
  engine.send({ text: "One" }, "m");
  await settle();
  const chat = engine.state().selectedId;
  await storage.writeFile!(chat, "blob", utf8("content"));
  requests[0]!.push({ type: "tool", call_id: "1", name: "give_file", input: { path: "a" } }, { type: "tool_result", file: { blob: "blob", name: "a", size: 7 } }, { type: "text", text: "Here" }, { type: "finish", truncated: false });
  requests[0]!.end();
  await settle();
  expect(await engine.givenFile("blob")).toEqual(utf8("content"));
  const reply = () => engine.state().conversations.find(({ id }) => id === engine.state().selectedId)!.messages.at(-1)!;
  const { id } = reply();
  engine.branch(id, "Copy");
  expect(reply().parts[0]).toMatchObject({ output: { file: { blob: undefined, name: "a" } } });
  engine.select(chat);
  await settle();
  await engine.erase(id, false);
  expect(await storage.readFile!(chat, "blob")).toBe(undefined);
});

test("names for the computer are single, readable steps of a path", () => {
  expect(uploadNames(["a.csv", "a.csv", "..", "x/y\\z\n", "p\u202Efdp.exe", ""])).toEqual(["a.csv", "a (2).csv", "file", "x_y_z_", "p_fdp.exe", "file (2)"]);
  const [long] = uploadNames([`${"长".repeat(200)}.pdf`]);
  expect([utf8(long!).length <= 255, long!.endsWith("长.pdf")]).toEqual([true, true]);
});

test("the first question waits for the computer, and the next one has it", async () => {
  const storage = memoryStorage();
  let made = () => {};
  const slow: ChatStorage = { ...storage, write: async (record) => {
    if (record.data.includes('"computer"')) await new Promise<void>((resolve) => { made = resolve; });
    return storage.write(record);
  } };
  const turns: Turn[] = [];
  const { transport } = fakeService({ chats: slow, answer: (turn) => { turns.push(turn); return {}; } });
  const engine = createChatEngine({ transport, storage: slow, account: "account", device: memoryValues(), onChange: () => {}, computerFor: () => OFFER });
  await Promise.all([engine.verify(), engine.load()]);
  await settle();
  engine.send({ text: "One" }, "m");
  await settle();
  expect([turns, Boolean(engine.state().computerReady)]).toEqual([[], false]);
  made();
  await settle();
  expect([turns.map(({ computer }) => Boolean(computer)), Boolean(engine.state().computerReady)]).toEqual([[true], true]);
  engine.send({ text: "Two" }, "m");
  await settle();
  expect([turns.map(({ computer }) => Boolean(computer)), engine.state().computerReady]).toEqual([[true, true], true]);
});

/** An engine whose service never gives the place for the computer. */
async function withoutPlace() {
  const storage = memoryStorage();
  const slow: ChatStorage = { ...storage, write: async (record) => {
    if (record.data.includes('"kind":"computer"')) await new Promise<void>(() => {});
    return storage.write(record);
  } };
  const turns: Turn[] = [];
  const { transport, cancelled } = fakeService({ chats: slow, answer: (turn) => { turns.push(turn); return {}; } });
  const engine = createChatEngine({ transport, storage: slow, account: "account", device: memoryValues(), onChange: () => {}, computerFor: () => OFFER });
  await Promise.all([engine.verify(), engine.load()]);
  await settle();
  return { engine, turns, cancelled };
}

test("where the place for the computer does not come, one question waits three seconds for it, and no other", async () => {
  const { engine, turns } = await withoutPlace();
  engine.send({ text: "One" }, "m");
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  expect(turns.length).toBe(0);
  await new Promise((resolve) => setTimeout(resolve, 700));
  expect(turns.map(({ computer }) => computer)).toEqual([undefined]);
  engine.send({ text: "Two" }, "m");
  await settle();
  expect(turns.map(({ computer }) => computer)).toEqual([undefined, undefined]);
});

/** An engine of a new person. `hear` is asked before the settings come, and `make` before the place for the computer is stored. */
async function newPerson({ hear = async () => {}, make, answer }: { hear?: () => Promise<void>; make: () => Promise<void>; answer: (turn: Turn) => void }) {
  const storage = memoryStorage();
  const slow: ChatStorage = {
    ...storage,
    record: async (chat, id) => { if (id === "account") await hear(); return storage.record(chat, id); },
    write: async (record) => { if (record.data.includes('"kind":"computer"')) await make(); return storage.write(record); },
  };
  const { transport } = fakeService({ chats: slow, answer: (turn) => { answer(turn); return {}; } });
  const engine = createChatEngine({ transport, storage: slow, account: "account", device: memoryValues(), onChange: () => {}, retryDelay: () => 10, computerFor: () => OFFER });
  await Promise.all([engine.verify(), engine.load()]);
  return engine;
}
const pause = (time: number) => new Promise<void>((resolve) => setTimeout(resolve, time));

test("slow settings, a place that does not come and a question in another chat have three seconds together", async () => {
  let made = () => {};
  const went: { after: number; computer: boolean }[] = [];
  const engine = await newPerson({
    hear: () => pause(2_000), make: () => new Promise((resolve) => { made = resolve; }),
    answer: ({ computer }) => went.push({ after: Date.now() - begun, computer: Boolean(computer) }),
  });
  const begun = Date.now();
  engine.send({ text: "One" }, "m");
  await pause(1_500);
  engine.create();
  engine.send({ text: "Two" }, "m");
  await pause(1_200);
  expect(went).toEqual([]);
  await pause(900);
  expect(went.map(({ computer }) => computer)).toEqual([false, false]);
  for (const { after } of went) expect(after >= 2_900 && after < 3_500).toBe(true);
  // The place is made all the same, for the next question.
  made();
  await settle();
  engine.send({ text: "Three" }, "m");
  await settle();
  expect(went.map(({ computer }) => computer)).toEqual([false, false, true]);
});

test("a question that is asked again after its start was lost has what is left of the three seconds", async () => {
  let tries = 0;
  const went: number[] = [];
  const engine = await newPerson({
    // It fails late, and then does not come.
    make: async () => { if (tries++) return new Promise<void>(() => {}); await pause(800); throw new ChatError("network", "No."); },
    answer: () => { if (went.push(Date.now() - begun) === 1) throw new ChatError("network", "Lost."); },
  });
  await settle();
  const begun = Date.now();
  engine.send({ text: "One" }, "m");
  await pause(3_500);
  expect([went.length, went[0]! < 1_500, went[1]! >= 2_900]).toEqual([2, true, true]);
});

test("a question that is stopped while it waits for the computer is not asked", async () => {
  const { engine, turns, cancelled } = await withoutPlace();
  engine.send({ text: "One" }, "m");
  await settle();
  const reply = engine.state().conversations[0]!.messages.at(-1)!;
  engine.stop();
  await settle();
  expect([turns.length, cancelled]).toEqual([0, [reply.role === "assistant" ? reply.run.id : ""]]);
  // Nor once the wait would be over.
  await new Promise((resolve) => setTimeout(resolve, 3_100));
  expect(turns.length).toBe(0);
});

test("a question that waits for the computer goes at once without it when the user turns it off", async () => {
  const { engine, turns } = await withoutPlace();
  engine.send({ text: "One" }, "m");
  await settle();
  engine.setComputer(false);
  await settle();
  expect(turns.map(({ computer }) => computer)).toEqual([undefined]);
});

test("an edit and another answer have the computer as the chat has it then", async () => {
  const { engine, send, turns } = await device(memoryStorage());
  await send("One");
  for (const on of [false, true]) {
    engine.setChatComputer(on);
    const before = turns.length;
    const path = () => activePath(engine.state().conversations.find(({ id }) => id === engine.state().selectedId)!);
    engine.retry(path().at(-1)!.id, "m");
    await settle();
    engine.edit(path()[0]!.id, { text: `Edited ${on}` }, "m");
    await settle();
    expect(turns.slice(before).map(({ computer }) => Boolean(computer))).toEqual([on, on]);
  }
});

test("a new chat without the computer makes no place for it and does not wait, and turning it off ends a wait", async () => {
  for (const before of [true, false]) {
    const { engine, turns } = await withoutPlace();
    if (before) engine.setChatComputer(false);
    engine.send({ text: "One" }, "m");
    await settle();
    expect(turns.length).toBe(before ? 1 : 0);
    if (!before) engine.setChatComputer(false);
    await settle();
    expect(turns.map(({ computer }) => computer)).toEqual([undefined]);
  }
  const storage = memoryStorage();
  const { transport } = fakeService({ chats: storage, answer: () => ({}) });
  const engine = createChatEngine({ transport, storage, account: "account", device: memoryValues(), onChange: () => {}, computerFor: () => OFFER });
  await Promise.all([engine.verify(), engine.load()]);
  engine.setChatComputer(false);
  engine.send({ text: "One" }, "m");
  await settle();
  await engine.saved();
  expect((await storage.heads()).some(({ data }) => data.includes('"kind":"computer"'))).toBe(false);
});

test("a run that has begun keeps the computer when the user turns it off for the chat", async () => {
  const storage = memoryStorage();
  const { transport, requests, cancelled } = fakeService({ chats: storage });
  const engine = createChatEngine({ transport, storage, account: "account", device: memoryValues(), onChange: () => {}, computerFor: () => OFFER });
  await Promise.all([engine.verify(), engine.load()]);
  await engine.makeComputer();
  engine.send({ text: "One" }, "m");
  await settle();
  engine.setChatComputer(false);
  await settle();
  requests[0]!.push({ type: "text", text: "Done" });
  requests[0]!.end();
  await settle();
  const reply = engine.state().conversations[0]!.messages.at(-1)!;
  expect([requests.map(({ turn }) => Boolean(turn.computer)), cancelled, reply.role === "assistant" && reply.status]).toEqual([[true], [], "done"]);
  engine.dispose();
});

test("files that an earlier version left with the computer go once, also where nothing else is saved of it", async () => {
  const storage = memoryStorage();
  const blobs = ["b1", "b2"];
  const old = { kind: "computer", uploads: blobs.map((blob) => ({ blob, name: blob })) };
  await storage.write({ chat: "c", id: "c", revision: 1, data: encode(old) });
  for (const blob of blobs) await storage.writeFile!("c", blob, utf8("old"));
  const removed: string[] = [];
  let works = false;
  const counted: ChatStorage = { ...storage, removeBlob: async (chat, blob) => {
    if (!works) throw new ChatError("network", "No.");
    removed.push(blob);
    await storage.removeBlob(chat, blob);
  } };
  await device(counted);
  expect(decode((await storage.record("c", "c"))!.data)).toEqual(old);
  works = true;
  await device(counted);
  await device(counted);
  expect([removed, decode((await storage.record("c", "c"))!.data)]).toEqual([blobs, { kind: "computer" }]);
});
