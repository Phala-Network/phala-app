import { expect, test } from "nsh/test";
import { documentFile, documentTitle } from "./beside";
import { prepareExport } from "./dialogs";
import { SESSION } from "./engine/drafts";
import { fakeService } from "./engine/fake-service";
import { readExport } from "./engine/import";
import { type ChatStorage, memoryStorage, memoryValues, plainStorage } from "./engine/storage";
import { recordsOf } from "./engine/stored";
import { attachmentsOf } from "./engine/tree";
import { ChatError, type Conversation, type Features, type Turn } from "./engine/types";
import { chatModels } from "./engine/wire";
import { createChatStore } from "./store";

const settle = (wait = 40) => new Promise((resolve) => setTimeout(resolve, wait));
const models = chatModels({ data: [{ id: "m", context_length: 100_000, supported_features: ["tools"] }] });
const LETTER = "# Letter\n\nDear Mr. Wang,";
const CHAT: Conversation = {
  id: "c", title: "Water", createdAt: 1, updatedAt: 1, chosen: {}, messages: [
    { role: "user", id: "q", parentId: null, createdAt: 1, parts: [{ type: "text", text: "Write" }] },
    { role: "assistant", id: "r", parentId: "q", createdAt: 2, model: "m", status: "done", parts: [{ type: "text", text: LETTER }], responses: [], run: { id: "run", cursor: 1, at: 2, state: "over" } },
  ],
};

async function opened(features: Features | Promise<Features> | "unheard" = { documents: {} }, kept: ChatStorage | Promise<ChatStorage> = plainStorage(memoryValues()), storage: ChatStorage = memoryStorage(), device = memoryValues()) {
  if (!(await storage.heads()).length) for (const record of recordsOf(CHAT)) await storage.write(record);
  const turns: Turn[] = [];
  const store = createChatStore({
    account: "account", storage, device, selected: "c", online: () => true, host: { openDevice: async () => kept },
    transport: {
      ...fakeService({ chats: storage, answer: (turn) => { turns.push(turn); return {}; } }).transport, listModels: async () => models,
      document: async () => ({}),
      features: async () => { if (features === "unheard") throw new ChatError("network", "No answer."); return { ...await features }; },
    },
  });
  await settle();
  const sentFiles = () => store.messages().filter(({ role }) => role === "user").slice(1).map((message) => attachmentsOf(message).map((part) => part.type === "file" && part.text));
  const ask = async (text: string) => { store.unsent.writeDraft((draft) => ({ ...draft, text })); const gone = store.sendDraft(); await settle(); return gone; };
  return { store, turns, storage, device, kept, sentFiles, ask };
}

test("a document is called by its heading or how it begins, and its file by that", () => {
  const value = (text: string, copy?: true) => ({ role: "document", id: "d", from: "r", session: "s", text, copy }) as const;
  expect([LETTER, "\n- **First** thing\nmore", "  ", "***"].map((text) => documentTitle(value(text)))).toEqual(["Letter", "First thing", "Document", "Document"]);
  expect([documentTitle(value(LETTER, true)), documentFile(value("# a/b: md")), documentFile(value(LETTER), "docx")]).toEqual(["Letter (copy)", "a b md.md", "Letter.docx"]);
});

test("nothing of it is there while the service does not offer it, and without a connection what it offered last counts", async () => {
  const without = await opened({});
  expect([without.store.beside.able(), without.store.beside.entries().length]).toEqual([false, 0]);
  const { storage, device, kept } = await opened();
  expect((await opened("unheard", kept, storage, device)).store.beside.able()).toBe(true);
  await opened({}, kept, storage, device);
  expect((await opened("unheard", kept, storage, device)).store.beside.able()).toBe(false);
});

test("the open document goes with each question as it is then, until it is taken off; one that was closed over the chat goes once", async () => {
  const { store: { beside, unsent }, sentFiles, ask } = await opened();
  beside.begin("r", LETTER);
  const pen = beside.shown()!;
  expect(pen.change(LETTER, `${LETTER} one`)).toBe(true);
  expect(await ask("First")).toBe("sent");
  pen.change(`${LETTER} one`, `${LETTER} two`);
  await ask("Second");
  expect(sentFiles()).toEqual([[`${LETTER} one`], [`${LETTER} two`]]);
  expect(unsent.draft().attachments).toEqual([]);
  beside.takeOff();
  await ask("Third");
  beside.open(beside.entries()[0]!);
  beside.close(true);
  await ask("Fourth");
  await ask("Fifth");
  expect(sentFiles().slice(2)).toEqual([[], [`${LETTER} two`], []]);
});

test("a message that does not go keeps no document in its draft", async () => {
  const { store, ask } = await opened();
  store.beside.begin("r", LETTER);
  expect(await ask(" ")).toBe("sent");
  store.beside.begin("r", LETTER);
  store.engine.disconnected();
  await ask("Waits");
  expect(store.unsent.draft().attachments).toEqual([]);
});

test("a document that another device changed shows as it is there, and one deleted there closes", async () => {
  const { store: { beside, engine } } = await opened();
  beside.begin("r", LETTER);
  beside.shown()!.change(LETTER, "One");
  await beside.shown()!.save();
  await settle(400);
  const [there] = await engine.documents.list("c");
  await engine.documents.write({ ...there!, value: { ...there!.value, session: "other", text: "Two" } });
  await beside.refresh();
  expect(beside.shown()!.current().value.text).toBe("Two");
  await engine.documents.erase((await engine.documents.list("c"))[0]!);
  await beside.refresh();
  expect([beside.shown(), beside.entries().length, beside.file()]).toEqual([undefined, 0, undefined]);
});

test("a backup has the documents, with words that only this device has, and brings them into another account", async () => {
  const { store } = await opened();
  store.beside.begin("r", LETTER);
  const pen = store.beside.shown()!;
  pen.change(LETTER, "Saved");
  await pen.save();
  store.beside.begin("r", LETTER);
  store.beside.shown()!.change(LETTER, "Only here");
  const { content, gaps } = (await prepareExport(store))!;
  expect(gaps).toEqual([]);
  const found = readExport(JSON.parse(content), { newId: () => crypto.randomUUID(), now: 5, missing: () => "" })!;
  const [chat] = found.chats;
  expect(chat!.documents!.map(({ text }) => text).sort()).toEqual(["Only here", "Saved"]);
  expect(chat!.documents!.every(({ from, id }) => from === chat!.messages[1]!.id && id !== pen.current().value.id)).toBe(true);
  const other = await opened();
  expect((await other.store.importChats(found.chats, [])).imported).toBe(1);
  expect((await other.store.engine.documents.list(chat!.id)).map(({ value }) => value.text).sort()).toEqual(["Only here", "Saved"]);
  expect(other.store.engine.state().conversations.some(({ documents }) => documents)).toBe(false);
});

/** A backup, and the chats that are in it. */
const backup = async (store: Awaited<ReturnType<typeof opened>>["store"]) => {
  const { content, gaps } = (await prepareExport(store))!;
  return { gaps, chats: readExport(JSON.parse(content), { newId: () => crypto.randomUUID(), now: 5, missing: () => "" })!.chats };
};

test("what goes with a question is taken at the press of Send: nothing opened later changes it, and a deletion takes it away", async () => {
  const { store, sentFiles } = await opened();
  const { beside, unsent } = store;
  const write = async (text: string) => { beside.begin("r", LETTER); const pen = beside.shown()!; pen.change(LETTER, text); await pen.save(); await settle(); return pen; };
  const press = (text: string) => { unsent.writeDraft((draft) => ({ ...draft, text, reading: [{ id: "f", name: "slow.pdf", cancel: () => {} }] })); return store.sendDraft(); };
  const read = async () => { unsent.writeReading("f", (draft) => ({ ...draft, reading: [] })); await settle(); };
  const own = await write("Private");
  const open = await write("Public");
  expect(await press("Review")).toBe("waits");
  open.change("Public", "Public, and later words");
  beside.open({ record: own.current() });
  expect(store.along()?.text).toBe("Public");
  await read();
  expect(sentFiles()).toEqual([["Public"]]);
  expect(store.along()?.text).toBe("Private");
  press("Again");
  await store.engine.documents.erase(own.current());
  await beside.refresh();
  expect(store.along()).toBe(undefined);
  await read();
  expect(sentFiles()).toEqual([["Public"], []]);
  // Deleted elsewhere while the same one is written on: that stays open, with its choice.
  beside.open({ record: open.current() });
  const again = beside.shown()!;
  press("Meanwhile");
  await store.engine.documents.erase(open.current());
  again.change(again.current().value.text, "Written on");
  await beside.refresh();
  expect([store.along(), beside.shown() === again]).toEqual([undefined, true]);
  await again.save();
  await again.keep();
  await read();
  // Taken off while it waits, the message is held for the user.
  press("Third");
  unsent.holdBack("c");
  beside.takeOff();
  await read();
  expect([store.along(), sentFiles().length]).toEqual([undefined, 3]);
});

test("a document deleted in any way goes with no question, also where it was closed over the chat", async () => {
  const { store: { beside, engine }, ask, sentFiles } = await opened();
  const write = async () => { beside.begin("r", LETTER); const pen = beside.shown()!; pen.change(LETTER, "Saved"); await pen.save(); await settle(); return pen; };
  // Elsewhere, after it was closed.
  const closed = await write();
  beside.close(true);
  await engine.documents.erase(closed.current());
  await beside.refresh();
  expect(beside.file()).toBe(undefined);
  // Elsewhere, while it has words that are not saved.
  const open = await write();
  await engine.documents.erase(open.current());
  open.change("Saved", "Discarded");
  await open.save();
  expect([open.deleted(), beside.file()]).toEqual([true, undefined]);
  beside.close(true);
  await beside.discard(open);
  expect([beside.file(), beside.entries().length]).toEqual([undefined, 0]);
  await ask("Next");
  expect(sentFiles()).toEqual([[]]);
});

test("a draft that was deleted elsewhere opens again with the same choice", async () => {
  const { store: { beside, engine } } = await opened();
  beside.begin("r", LETTER);
  const pen = beside.shown()!;
  pen.change(LETTER, "Saved");
  await pen.save();
  await engine.documents.erase(pen.current());
  pen.change("Saved", "Saved and more");
  await pen.save();
  beside.close();
  beside.open(beside.entries()[0]!);
  await beside.refresh();
  expect([beside.shown()?.deleted(), beside.shown()?.status(), beside.shown()?.current().value.text]).toEqual([true, "device", "Saved and more"]);
  await beside.shown()!.keep();
  expect([beside.shown()?.status(), beside.file()?.text]).toEqual(["saved", "Saved and more"]);
});

test("a backup has both texts where the device and the service differ, and says what could not be read", async () => {
  const { store, kept, storage } = await opened();
  const { beside, engine } = store;
  beside.begin("r", LETTER);
  const pen = beside.shown()!;
  pen.change(LETTER, "Saved");
  await pen.save();
  const there = pen.current();
  pen.change("Saved", "Mine");
  await pen.note();
  await engine.documents.write({ ...there, value: { ...there.value, session: "other", text: "Theirs" } });
  storage.write = async () => { throw new ChatError("network", "No answer."); };
  const { gaps, chats } = await backup(store);
  expect([gaps, chats[0]!.documents!.map(({ text, copy }) => [text, copy])]).toEqual([[], [["Theirs", undefined], ["Mine", true]]]);
  // Another window that is open has words of its own.
  const device = await kept;
  await device.write({ chat: `${SESSION}other`, id: `${SESSION}other`, revision: 1, data: "?" });
  expect((await backup(store)).gaps).toHaveLength(1);
});

test("a backup says so when documents at the service could not be read", async () => {
  const { store, storage } = await opened();
  const { records } = storage;
  // The messages are read first, and then the documents.
  storage.records = async (...asked) => asked[1] ? Object.assign([], { failure: new ChatError("service", "No."), partial: new Set(["c"]) }) : records(...asked);
  expect((await backup(store)).gaps).toHaveLength(1);
});

test("before signing out, words that wait count whether or not documents are offered, and so does a device that cannot be read", async () => {
  const features: Features = { documents: {} };
  const { store, storage, device, kept } = await opened(features);
  const { write } = storage;
  storage.write = async () => { throw new ChatError("network", "No answer."); };
  store.beside.begin("r", LETTER);
  store.beside.shown()!.change(LETTER, "Last words");
  await store.beside.shown()!.note();
  delete features.documents;
  await store.connect();
  storage.write = write;
  const later = await opened({}, kept, storage, device);
  expect([later.store.beside.able(), await later.store.beside.waits()]).toEqual([false, true]);
  expect(await (await opened()).store.beside.waits()).toBe(false);
  expect(await (await opened({}, Promise.reject(new Error("Damaged.")))).store.beside.waits()).toBe(true);
});

test("while documents are not offered nothing of them is written, and what waits is saved once they are again", async () => {
  const features: Features = { documents: {} };
  const { store, storage } = await opened(features);
  const { beside, engine } = store;
  const { write } = storage;
  storage.write = async () => { throw new ChatError("network", "No answer."); };
  beside.begin("r", LETTER);
  const pen = beside.shown()!;
  pen.change(LETTER, "Waits");
  await pen.save();
  delete features.documents;
  storage.write = write;
  await store.connect();
  await settle();
  const { records } = storage;
  let asked = 0;
  storage.records = (...about) => { asked++; return records(...about); };
  await pen.save();
  expect(asked).toBe(0);
  expect([beside.able(), pen.status(), (await engine.documents.list("c")).length]).toEqual([false, "device", 0]);
  features.documents = {};
  await store.connect();
  await settle();
  expect([pen.status(), (await engine.documents.list("c")).map(({ value }) => value.text)]).toEqual(["saved", ["Waits"]]);

  const { chats } = await backup(store);
  const other = await opened({});
  expect((await other.store.importChats(chats, [])).imported).toBe(1);
  const docs = other.store.engine.documents;
  const [saved] = await docs.list(chats[0]!.id);
  if (!saved) throw new Error("Missing imported document.");
  expect(saved.value.text).toBe("Waits");
  for (const revision of [0, saved.revision]) {
    const value = { ...saved.value, id: revision ? saved.value.id : crypto.randomUUID(), text: "Change" };
    expect(await docs.write({ ...saved, revision, value }).then(() => false, (error) => error instanceof ChatError)).toBe(true);
  }
  expect(await docs.list(saved.chat)).toEqual([saved]);
  expect((await backup(other.store)).chats.flatMap((chat) => chat.documents ?? []).map(({ text }) => text)).toEqual(["Waits"]);
  await docs.erase(saved);
  expect(await docs.list(saved.chat)).toEqual([]);
});

/** A device with words that a closed window could not save. */
const left = async () => {
  const first = await opened();
  const { write } = first.storage;
  first.storage.write = async () => { throw new ChatError("network", "No answer."); };
  first.store.beside.begin("r", LETTER);
  first.store.beside.shown()!.change(LETTER, "Left behind");
  await first.store.beside.shown()!.note();
  return { ...first, kept: await first.kept, write };
};

test("a recovered document stays in the list when it saves before the first list arrives", async () => {
  const { store, kept, storage, device } = await opened();
  store.beside.begin("r", LETTER);
  const pen = store.beside.shown();
  if (!pen) throw new Error("The document did not open.");
  pen.change(LETTER, "One");
  await pen.save();
  pen.change("One", "One two");
  await pen.note();

  // The chat loads, and the recovered edit can be saved even when listing documents fails.
  const next = await opened({ documents: {} }, kept, {
    ...storage,
    records: async (...asked) => {
      if (!asked[1]) throw new ChatError("network", "No list yet.");
      return storage.records(...asked);
    },
  }, device);
  expect((await store.engine.documents.list("c")).map(({ value }) => value.text)).toEqual(["One two"]);
  expect(next.store.beside.entries().map(({ record }) => record.value.text)).toEqual(["One two"]);
});

test("a backup waits for the words that a closed window left, and says so when that takes too long", async () => {
  const { kept, storage, device } = await left();
  const { heads } = kept;
  const slow = (wait: number): ChatStorage => ({ ...kept, heads: async () => { await settle(wait); return heads(); } });
  const found = await backup((await opened({ documents: {} }, slow(300), storage, device)).store);
  expect([found.gaps, found.chats[0]!.documents?.map(({ text }) => text)]).toEqual([[], ["Left behind"]]);
  const late = await backup((await opened({ documents: {} }, slow(9000), storage, device)).store);
  expect([late.gaps.length, late.chats[0]!.documents]).toEqual([1, undefined]);
}, 20_000);

test("what was offered last writes nothing before the service has said what it offers now", async () => {
  const { kept, storage, device, write } = await left();
  storage.write = write;
  let answer = (_features: Features) => {};
  const { store } = await opened(new Promise((resolve) => { answer = resolve; }), kept, storage, device);
  await settle(200);
  const texts = async () => (await store.engine.documents.list("c")).map(({ value }) => value.text);
  expect([store.beside.able(), await texts()]).toEqual([true, []]);
  answer({ documents: {} });
  await settle(200);
  expect(await texts()).toEqual(["Left behind"]);
});

test("two changes while another chat is open keep Undo back to the original draft", async () => {
  const { store: { beside, engine } } = await opened();
  beside.begin("r", LETTER);
  const pen = beside.shown();
  if (!pen) throw new Error("No open letter");
  pen.change(LETTER, "First");
  await pen.save();
  beside.close();
  engine.create();
  for (const [before, after] of [["First", "Second"], ["Second", "Third"]] as const) {
    const writer = beside.writing.pen(pen.current());
    if (!writer) throw new Error("No writer");
    expect(writer.apply(before, after, after.length, crypto.randomUUID())).toBe(true);
    beside.writing.show(writer, pen);
    await writer.save();
    pen.receive(writer.current());
  }
  engine.select("c");
  await beside.refresh();
  beside.open({ record: pen.current() });
  expect(beside.shown()?.previousEdit()).toBe("First");
});

test("regenerating a reply and editing its question keep the document bound at Send", async () => {
  const { store, turns, ask } = await opened({ documents: { write: true } });
  store.beside.begin("r", LETTER);
  await ask("Shorter");
  const reply = store.messages().at(-1);
  if (!reply?.parentId) throw new Error("Missing reply");
  store.beside.close();
  store.engine.retry(reply.id, "m");
  await settle();
  store.engine.edit(reply.parentId, { text: "Make it shorter" }, "m");
  await settle();
  expect(turns.map((turn) => turn.document?.open)).toEqual([true, true, true]);
});

test("opening a document keeps the enabled cloud computer available on the same question", async () => {
  const storage = { ...memoryStorage(), sendRunFile: async () => {} };
  const { store, turns, ask } = await opened({ documents: { write: true }, workspace: { maxFileBytes: 1000, maxFiles: 2 } }, undefined, storage);
  await store.engine.makeComputer();
  store.beside.begin("r", LETTER);
  await ask("Calculate and update");
  const sent = turns.at(-1);
  expect([sent?.document?.open, sent?.computer?.files.length]).toEqual([true, 1]);
});

test("an unseen edit saved as a conflict copy opens separately from the other device’s version", async () => {
  const { store: { beside, engine } } = await opened();
  beside.begin("r", LETTER);
  const pen = beside.shown();
  if (!pen) throw new Error("No letter");
  pen.change(LETTER, "First");
  await pen.save();
  beside.close();
  engine.create();
  const writer = beside.writing.pen(pen.current());
  if (!writer) throw new Error("No writer");
  const before = writer.current();
  await beside.service.write({ ...before, value: { ...before.value, session: "other", text: "Elsewhere" } });
  writer.apply("First", "First edited", 12, crypto.randomUUID());
  beside.writing.show(writer, pen);
  await writer.save();
  engine.select("c");
  await beside.refresh();
  const other = beside.entries().find(({ record }) => record.value.id === before.value.id);
  if (!other) throw new Error("Missing original");
  beside.open(other);
  expect(beside.shown()?.current().value.text).toBe("Elsewhere");
  beside.open({ record: writer.current() });
  expect(beside.shown()?.previousEdit()).toBe("First");
});
