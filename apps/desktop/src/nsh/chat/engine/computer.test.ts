import { expect, test } from "nsh/test";
import { utf8 } from "../service/bytes";
import { uploadNames } from "./asking";
import { createChatEngine } from "./engine";
import { fakeService } from "./fake-service";
import { type ChatStorage, memoryStorage, memoryValues } from "./storage";
import { decode, encode, type StoredComputer } from "./stored";
import { ChatError, type FilePart, type Turn } from "./types";

const document = (id: string, name: string, text: string, size = text.length): FilePart => ({ type: "file", id, name, mediaType: "", size, text });
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

async function device(storage: ChatStorage) {
  const turns: Turn[] = [];
  const originals = new Map([["pdf", utf8("%PDF")]]);
  const { transport } = fakeService({ chats: storage, answer: (turn) => { turns.push(turn); return {}; } });
  const engine = createChatEngine({
    transport, storage, account: "account", device: memoryValues(), onChange: () => {},
    searches: () => true, usesComputer: (model) => model === "m", originalOf: (id) => originals.get(id),
  });
  await Promise.all([engine.verify(), engine.load()]);
  const send = async (text: string, attachments: FilePart[] = [], model = "m") => {
    engine.send({ text, attachments }, model);
    await settle();
    await engine.saved();
    return turns.at(-1)!;
  };
  /** The files that wait for the computer, with their content. */
  const waiting = async (computer: string) => {
    const { uploads = [] } = decode<StoredComputer>((await storage.record(computer, computer))!.data);
    return Promise.all(uploads.map(async ({ blob, name }) => [name, new TextDecoder().decode(await storage.readFile!(computer, blob))]));
  };
  return { engine, send, waiting, turns };
}

test("a chat uses the computer only while it is on, and never with web search", async () => {
  const { engine, send } = await device(memoryStorage());
  engine.setSearch(true);
  engine.setComputer(true);
  const { computer, search } = await send("One");
  expect([Boolean(computer), search]).toEqual([true, undefined]);
  // Another model cannot use it.
  expect((await send("Two", [], "small")).computer).toBe(undefined);
  engine.setSearch(true);
  const third = await send("Three");
  expect([third.computer, third.search]).toEqual([undefined, true]);
  engine.create({ temporary: true });
  engine.setComputer(true);
  expect((await send("Four")).computer).toBe(undefined);
});

test("the computer gets each file once, as it was attached, also one from before it was turned on", async () => {
  const { engine, send, waiting } = await device(memoryStorage());
  await send("Read this", [document("pdf", "a.pdf", "its text", 900)]);
  engine.setComputer(true);
  // The second PDF was attached before the app was opened again.
  const { computer } = await send("And these", [document("csv", "a.csv", "1,2"), document("old", "../b.pdf", "text of b", 900)]);
  const all = [["a.pdf", "%PDF"], ["a.csv", "1,2"], [".._b.pdf.txt", "text of b"]];
  expect(await waiting(computer!)).toEqual(all);
  expect((await send("Go on")).computer).toBe(computer);
  expect(await waiting(computer!)).toEqual(all);
});

test("every device uses the same computer, and what the service wrote about it stays", async () => {
  const storage = memoryStorage();
  const first = await device(storage);
  const second = await device(storage);
  first.engine.setComputer(true);
  const { computer } = await first.send("One", [document("a", "a", "a")]);
  // A run saved the files, of which the first device does not know yet.
  const saved = { kind: "computer", files: { pieces: ["p"], size: 7, savedAt: 9 }, pending: [], uploads: [] };
  await storage.write({ chat: computer!, id: computer!, revision: 3, data: encode(saved) });
  await first.send("Two", [document("b", "b", "b")]);
  const { uploads, ...others } = decode<StoredComputer>((await storage.record(computer!, computer!))!.data);
  expect([others, uploads?.map(({ name }) => name)]).toEqual([{ kind: "computer", files: saved.files, pending: [] }, ["b"]]);
  expect(first.engine.state().computer).toEqual({ files: { size: 7, savedAt: 9 }, attached: true });

  // Two devices may each have made one. The one with files is used.
  second.engine.setComputer(true);
  await second.send("Three");
  const later = await device(storage);
  later.engine.setComputer(true);
  expect((await later.send("Four")).computer).toBe(computer);
  await later.engine.removeComputer();
  expect([later.engine.state().computer, (await storage.heads()).filter(({ data }) => data.includes('"kind"')).length]).toEqual([undefined, 0]);
});

test("a new computer gets the files from before again, and turning on both keeps the computer on every device", async () => {
  const storage = memoryStorage();
  const first = await device(storage);
  first.engine.setComputer(true);
  const { computer } = await first.send("One", [document("a", "a", "a")]);
  await storage.write({ chat: computer!, id: computer!, revision: 3, data: encode({ kind: "computer", files: { pieces: ["p"], size: 7, savedAt: 9 } }) });
  await first.engine.refresh(computer!);
  await first.engine.removeComputer();
  const next = (await first.send("Two")).computer!;
  expect([next === computer, await first.waiting(next)]).toEqual([false, [["a", "a"]]]);

  first.engine.setComputer(false);
  await first.engine.saved();
  const second = await device(storage);
  const chat = first.engine.state().selectedId;
  second.engine.select(chat);
  await settle();
  first.engine.setSearch(true);
  await first.engine.saved();
  second.engine.setComputer(true);
  await second.engine.saved();
  await first.engine.refresh(chat);
  for (const { engine } of [first, second]) {
    const { search, computer: on } = engine.state().conversations.find(({ id }) => id === chat)!;
    expect([search, on]).toEqual([undefined, true]);
  }
});

test("a slow upload does not hold up another chat, and goes on when it is asked for again", async () => {
  const storage = memoryStorage();
  let arrive = () => {};
  let writes = 0;
  const line = new Promise<void>((resolve) => { arrive = resolve; });
  const { engine, send, turns, waiting } = await device({ ...storage, writeFile: async (...file) => { writes += 1; await line; await storage.writeFile!(...file); } });
  engine.setComputer(true);
  await send("One", [document("a", "a", "a")]);
  const chat = engine.state().selectedId;
  engine.create();
  await send("Other");
  expect(turns.length).toBe(1);
  engine.select(chat);
  engine.stop();
  await settle();
  engine.retry(engine.state().conversations.find(({ id }) => id === chat)!.messages.at(-1)!.id, "m");
  await settle();
  arrive();
  await settle();
  expect([turns.length, writes, await waiting(turns[1]!.computer!)]).toEqual([2, 1, [["a", "a"]]]);
});

test("without its files a run does not start, and the next try has them", async () => {
  const storage = memoryStorage();
  let full = true;
  const { engine, send, turns, waiting } = await device({
    ...storage, writeFile: async (...file) => { if (full) throw new ChatError("storageFull", "Full."); await storage.writeFile!(...file); },
  });
  engine.setComputer(true);
  await send("One", [document("a", "a", "a")]);
  const reply = engine.state().conversations[0]!.messages.at(-1)!;
  expect([turns.length, reply.role === "assistant" && reply.error?.kind]).toEqual([0, "storageFull"]);
  full = false;
  engine.retry(reply.id, "m");
  await settle();
  expect(await waiting(turns[0]!.computer!)).toEqual([["a", "a"]]);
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
