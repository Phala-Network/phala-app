import { expect, test } from "nsh/test";
import { utf8 } from "../service/bytes";
import { uploadNames } from "./asking";
import { createChatEngine } from "./engine";
import { fakeService } from "./fake-service";
import { type ChatStorage, memoryStorage, memoryValues } from "./storage";
import { decode, encode, type StoredComputer } from "./stored";
import { ChatError, type Features, type FilePart, type Turn } from "./types";

const document = (id: string, name: string, text: string, size = text.length): FilePart => ({ type: "file", id, name, mediaType: "", size, text });
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

const NEW = { maxFileBytes: 1, edits: true, withSearch: true };

async function device(storage: ChatStorage, offer: Features["computer"] = NEW) {
  const turns: Turn[] = [];
  const originals = new Map([["pdf", utf8("%PDF")]]);
  const { transport } = fakeService({ chats: storage, answer: (turn) => { turns.push(turn); return {}; } });
  const engine = createChatEngine({
    transport, storage, account: "account", device: memoryValues(), onChange: () => {},
    searches: () => true, computerFor: (model) => model === "m" ? offer : undefined, originalOf: (id) => originals.get(id),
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

test("every stored chat has the computer until the user turns it off, on every device", async () => {
  const storage = memoryStorage();
  const { engine, send } = await device(storage);
  const first = await send("One");
  expect([Boolean(first.computer), first.edits, first.search]).toEqual([true, true, undefined]);
  // Another model cannot use it.
  expect((await send("Two", [], "small")).computer).toBe(undefined);
  engine.setSearch(true);
  const third = await send("Three");
  expect([Boolean(third.computer), third.search]).toEqual([true, true]);
  engine.create({ temporary: true });
  expect((await send("Four")).computer).toBe(undefined);

  engine.create();
  engine.setComputer(false);
  const off = await send("Five");
  expect(off.computer).toBe(undefined);
  const other = await device(storage);
  expect((await other.send("Six")).computer).toBe(undefined);
  other.engine.setComputer(true);
  expect(Boolean((await other.send("Seven")).computer)).toBe(true);
  expect(other.engine.state().settings.computer).toBe(undefined);
});

test("an older service gets the search that the user turned on, and no word that it does not know", async () => {
  const { engine, send } = await device(memoryStorage(), { maxFileBytes: 1 });
  const first = await send("One");
  expect([Boolean(first.computer), first.edits]).toEqual([true, undefined]);
  engine.setSearch(true);
  const second = await send("Two");
  expect([second.computer, second.search]).toEqual([undefined, true]);
});

test("nobody's computer is used before the settings are read", async () => {
  const storage = memoryStorage();
  const before = await device(storage);
  before.engine.setComputer(false);
  await before.engine.saved();
  const turns: Turn[] = [];
  const { transport } = fakeService({ chats: storage, answer: (turn) => { turns.push(turn); return {}; } });
  const engine = createChatEngine({ transport, storage, account: "account", device: memoryValues(), onChange: () => {}, computerFor: () => NEW });
  await engine.verify();
  engine.send({ text: "One" }, "m");
  await settle();
  expect(turns.length).toBe(0);
  await engine.load();
  for (let tries = 0; tries < 100 && !turns.length; tries++) await settle();
  expect(turns.map(({ computer }) => computer)).toEqual([undefined]);
});

test("a file that no step used goes after a day, and no device sends one twice", async () => {
  const storage = memoryStorage();
  const { send, waiting } = await device(storage);
  const { computer } = await send("One", [document("a", "a", "a")]);
  const other = await device(storage);
  // The same question again, on another device, in the same chat.
  other.engine.select(other.engine.state().conversations[0]!.id);
  await settle();
  await other.send("Two", [document("b", "b", "b")]);
  expect(await other.waiting(computer!)).toEqual([["a", "a"], ["b", "b"]]);
  const record = (await storage.record(computer!, computer!))!;
  const stored = decode<StoredComputer>(record.data);
  const old = stored.uploads!.map((upload) => upload.name === "a" ? { ...upload, at: Date.now() - 25 * 60 * 60_000 } : upload);
  await storage.write({ ...record, revision: record.revision + 1, data: encode({ ...stored, uploads: old }) });
  const later = await device(storage);
  await later.send("In a new chat");
  expect(await waiting(computer!)).toEqual([["b", "b"]]);
  expect(await storage.readFile!(computer!, old[0]!.blob)).toBe(undefined);
});

test("the computer gets each file once, as it was attached, also one from before it was turned on", async () => {
  const { engine, send, waiting } = await device(memoryStorage());
  engine.setComputer(false);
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
  const { computer } = await first.send("One", [document("a", "a", "a")]);
  // A run saved the files, of which the first device does not know yet.
  const saved = { kind: "computer", files: { pieces: ["p"], size: 7, savedAt: 9 }, pending: [], uploads: [] };
  await storage.write({ chat: computer!, id: computer!, revision: 3, data: encode(saved) });
  await first.send("Two", [document("b", "b", "b")]);
  const { uploads, ...others } = decode<StoredComputer>((await storage.record(computer!, computer!))!.data);
  expect([others, uploads?.map(({ name }) => name)]).toEqual([{ kind: "computer", files: saved.files, pending: [] }, ["b"]]);
  expect(first.engine.state().computer).toEqual({ files: { size: 7, savedAt: 9 }, attached: true });

  // Two devices may each have made one. The one with files is used.
  await second.send("Three");
  const later = await device(storage);
  expect((await later.send("Four")).computer).toBe(computer);
  await later.engine.removeComputer();
  expect([later.engine.state().computer, (await storage.heads()).filter(({ data }) => data.includes('"kind"')).length]).toEqual([undefined, 0]);
});

test("a new computer gets the files from before again", async () => {
  const storage = memoryStorage();
  const first = await device(storage);
  const { computer } = await first.send("One", [document("a", "a", "a")]);
  await storage.write({ chat: computer!, id: computer!, revision: 3, data: encode({ kind: "computer", files: { pieces: ["p"], size: 7, savedAt: 9 } }) });
  await first.engine.refresh(computer!);
  await first.engine.removeComputer();
  const next = (await first.send("Two")).computer!;
  expect([next === computer, await first.waiting(next)]).toEqual([false, [["a", "a"]]]);
});

test("a slow upload does not hold up another chat, and goes on when it is asked for again", async () => {
  const storage = memoryStorage();
  let arrive = () => {};
  let writes = 0;
  const line = new Promise<void>((resolve) => { arrive = resolve; });
  const { engine, send, turns, waiting } = await device({ ...storage, writeFile: async (...file) => { writes += 1; await line; await storage.writeFile!(...file); } });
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

test("without a connection for its files a run does not start, and without room for them it has no computer", async () => {
  const storage = memoryStorage();
  let fails: ChatError | undefined = new ChatError("service", "No.");
  const { engine, send, turns, waiting } = await device({
    ...storage, writeFile: async (...file) => { if (fails) throw fails; await storage.writeFile!(...file); },
  });
  await send("One", [document("a", "a", "a")]);
  const last = () => engine.state().conversations[0]!.messages.at(-1)!;
  const reply = last();
  expect([turns.length, reply.role === "assistant" && reply.error?.kind]).toEqual([0, "service"]);
  fails = new ChatError("storageFull", "Full.");
  engine.retry(reply.id, "m");
  await settle();
  expect(turns.map(({ computer }) => computer)).toEqual([undefined]);
  fails = undefined;
  engine.retry(last().id, "m");
  await settle();
  expect(await waiting(turns[1]!.computer!)).toEqual([["a", "a"]]);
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
