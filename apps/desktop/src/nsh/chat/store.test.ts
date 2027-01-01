import { signal } from "nsh";
import { addPhoto, receive } from "./Composer";
import { expect, test } from "nsh/test";
import { fakeService, idleService } from "./engine/fake-service";
import { type ChatStorage, type HeadChange, type HeadNews, memoryStorage, memoryValues } from "./engine/storage";
import { encode } from "./engine/stored";
import { activePath, textOf } from "./engine/tree";
import { ChatError, type Features, type Turn } from "./engine/types";
import { chatModels } from "./engine/wire";
import { createChatStore } from "./store";
import type { ErasedNews } from "./unsent";

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
const models = chatModels({ data: [{ id: "m", reasoning: { mandatory: false, supported_efforts: ["high", "none"], default_effort: "high" } }] });

/** Sends one message where the user turned thinking off earlier, and the service answers so when asked what it offers. */
async function sentWith(...answers: (Features | undefined)[]) {
  const turns: Turn[] = [];
  const storage = memoryStorage();
  const device = memoryValues();
  await device.setItem("chat.thinking", JSON.stringify({ m: "none" }));
  const store = createChatStore({
    account: "account", storage, device, online: () => true,
    transport: {
      ...fakeService({ chats: storage, answer: (turn) => { turns.push(turn); return {}; } }).transport,
      listModels: async () => models,
      features: async () => {
        const answer = answers.shift();
        if (!answer) throw new ChatError("network", "No answer.");
        return answer;
      },
    },
  });
  await settle();
  store.engine.send({ text: "Hi" }, "m");
  await settle();
  return { sent: turns.map(({ thinking }) => thinking), shown: store.thinking()?.chosen, kept: store.selected().thinking };
}

test("a chosen level of thinking is asked about again before the message goes, and stays with the chat if it cannot be had", async () => {
  expect(await sentWith({ reasoning: {} })).toEqual({ sent: ["none"], shown: "none", kept: { m: "none" } });
  expect(await sentWith(undefined, { reasoning: {} })).toEqual({ sent: ["none"], shown: "none", kept: { m: "none" } });
  expect(await sentWith(undefined, undefined)).toEqual({ sent: [undefined], shown: undefined, kept: { m: "none" } });
  // This service never had it.
  expect(await sentWith({})).toEqual({ sent: [undefined], shown: undefined, kept: undefined });
});

test("only the start takes a proof that was just made: not a user who asks, nor a connection that comes back", async () => {
  const checks: boolean[] = [];
  const idle = idleService({});
  const online = signal(true);
  const open = () => createChatStore({
    account: "account", storage: memoryStorage(), device: memoryValues(), online,
    transport: { ...idle, verify: async (signal, report, again) => { checks.push(again); await idle.verify(signal, report, again); throw new ChatError("network", "No answer."); } },
  });
  const store = open();
  await settle();
  await store.connect();
  online.set(false);
  await settle();
  online.set(true);
  await settle();
  expect(checks).toEqual([false, true, true]);
  online.set(false);
  open();
  await settle();
  online.set(true);
  await settle();
  // Both stores: neither had a connection until now.
  expect(checks.slice(3)).toEqual([true, true]);
});

test("what is written for a chat goes with it when another device deletes it", async () => {
  let tell = (_changes: HeadChange[]) => {};
  const storage = { ...memoryStorage(), changes: () => new Promise<HeadNews>((resolve) => { tell = (changes) => resolve({ changes, heard: true }); }) };
  const store = createChatStore({ account: "account", storage, device: memoryValues(), online: () => true, transport: fakeService({ chats: storage, answer: () => ({}) }).transport });
  await settle();
  store.engine.send({ text: "Hi" }, "m");
  await settle();
  const { id } = store.selected();
  store.unsent.writeDraft((draft) => ({ ...draft, text: "Not sent" }));
  tell([{ chat: id, head: undefined }]);
  await settle();
  expect([store.selected().id === id, store.unsent.any()]).toEqual([false, false]);
});

const PIXEL = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), (letter) => letter.charCodeAt(0));

/** A store with a chat that has one message, and how to put a draft with a file being read into the open chat. */
async function withFiles({ host, answers = true }: { host?: Parameters<typeof createChatStore>[0]["host"]; answers?: boolean } = {}) {
  const turns: Turn[] = [];
  const storage = memoryStorage();
  const store = createChatStore({
    host, account: "account", storage, device: memoryValues(), online: () => true,
    transport: { ...fakeService({ chats: storage, answer: answers ? (turn) => { turns.push(turn); return {}; } : undefined }).transport, listModels: async () => models.map((model) => ({ ...model, acceptsImages: true })), features: async () => ({}) },
  });
  await settle();
  store.engine.send({ text: "Hi" }, "m");
  await settle();
  const write = (text: string) => {
    const id = crypto.randomUUID();
    const take = (more: object) => store.unsent.writeReading(id, (draft) => ({ ...draft, reading: draft.reading.filter((item) => item.id !== id), ...more }));
    store.unsent.writeDraft((draft) => ({ ...draft, text, reading: [{ id, name: "a.txt", cancel: () => take({ goesTo: undefined }) }] }));
    return {
      end: () => take({ attachments: [{ type: "file" as const, id, name: "a.txt", mediaType: "text/plain", size: 4, text: "File" }] }),
      cancel: () => store.unsent.draft().reading[0]!.cancel(),
    };
  };
  const written = (id: string) => store.engine.state().conversations.find((chat) => chat.id === id)?.messages.filter(({ role }) => role === "user").map(({ parts }) => parts.map(({ type }) => type).join()) ?? [];
  return { store, write, written, first: store.selected().id };
}

test("a message sent while its file is read goes with the file, to the chat it was sent in", async () => {
  const { store, write, written, first } = await withFiles();
  const file = write("Sum it up");
  expect(store.sendDraft()).toBe("waits");
  await settle();
  expect(written(first)).toEqual(["text"]);
  store.engine.create();
  store.unsent.writeDraft((draft) => ({ ...draft, text: "Another" }));
  file.end();
  await settle();
  expect(written(first)).toEqual(["text", "file,text"]);
  expect([store.unsent.draft(first).text, store.unsent.draft().text, store.messages().length]).toEqual(["", "Another", 0]);
});

test("a message that waits for its file stays when the file is taken off, the user changes it, or holds it back", async () => {
  const { store, write, written, first } = await withFiles();
  for (const change of [
    (file: ReturnType<typeof write>) => file.cancel(),
    () => store.unsent.writeDraft((draft) => ({ ...draft, text: `${draft.text}!` })),
    () => store.unsent.holdBack(first),
  ]) {
    const file = write("Sum it up");
    expect(store.sendDraft()).toBe("waits");
    change(file);
    file.end();
    await settle();
    expect(written(first)).toEqual(["text"]);
    expect(store.unsent.draft().text).toContain("Sum it up");
    store.unsent.writeDraft((draft) => ({ ...draft, attachments: [] }));
  }
});

test("a message goes nowhere from a chat in the bin whose reply is still written", async () => {
  const { store, write, first } = await withFiles({ answers: false });
  const file = write("Sum it up");
  expect(store.sendDraft()).toBe("waits");
  await store.engine.bin(first);
  file.end();
  await settle();
  expect([store.unsent.writing(first), store.unsent.waiting(first), store.unsent.draft(first).text]).toEqual([true, false, "Sum it up"]);
});

test("a message waits for a photo that the camera has yet to give, and stays if there is none", async () => {
  let give = (_photo?: File) => {};
  const { store, written, first } = await withFiles({ host: { takePhoto: () => new Promise((resolve) => { give = resolve; }) } });
  for (const [photo, sent] of [[undefined, ["text"]], [new File([PIXEL], "a.png", { type: "image/png" }), ["text", "image,text"]]] as const) {
    store.unsent.writeDraft((draft) => ({ ...draft, text: "What is this?" }));
    void addPhoto(store);
    expect(store.sendDraft()).toBe("waits");
    give(photo);
    await settle();
    expect(written(first)).toEqual(sent);
    expect([store.unsent.draft().text, store.unsent.draft().reading.length]).toEqual([photo ? "" : "What is this?", 0]);
  }
});

test("a message waits for a file dropped by its path, and stays if it cannot be read", async () => {
  const { store, written, first } = await withFiles();
  store.unsent.writeDraft((draft) => ({ ...draft, text: "Sum it up" }));
  void receive(store, { files: [], uris: ["file:///is/not/there.png"] });
  expect(store.sendDraft()).toBe("waits");
  await settle();
  expect([written(first), store.unsent.draft().text, store.unsent.draft().reading.length]).toEqual([["text"], "Sum it up", 0]);
});

test("a message that waits in a new chat goes nowhere once the user leaves that chat", async () => {
  const { store, write, written, first } = await withFiles();
  store.engine.create();
  const file = write("Sum it up");
  expect(store.sendDraft()).toBe("waits");
  store.engine.select(first);
  store.engine.create();
  file.end();
  await settle();
  expect([written(first), store.messages().length, store.unsent.draft().text, store.unsent.draft().attachments.length]).toEqual([["text"], 0, "Sum it up", 1]);
});

test("a new chat asked for while the chats load stays open, and otherwise the chat from before opens", async () => {
  const saved = memoryStorage();
  const before = createChatStore({ account: "account", storage: saved, device: memoryValues(), online: () => true, transport: fakeService({ chats: saved, answer: () => ({}) }).transport });
  await settle();
  before.engine.send({ text: "Hi" }, "m");
  await settle();
  const { id } = before.selected();
  const storage = { ...saved, heads: () => new Promise<void>((resolve) => { setTimeout(resolve, 20); }).then(() => saved.heads()) };
  const reopened = async (press?: (store: typeof before) => void) => {
    const store = createChatStore({ account: "account", storage, device: memoryValues(), online: () => true, transport: idleService({}), selected: id });
    expect(store.history().state).toBe("loading");
    press?.(store);
    await store.loaded;
    return store.selected();
  };
  expect((await reopened()).id).toBe(id);
  expect((await reopened(({ engine }) => engine.create())).id === id).toBe(false);
  expect((await reopened(({ engine }) => engine.create({ temporary: true }))).temporary).toBe(true);
});

/** A store on a device whose connection the test cuts. Another with the same `kept` is the app opened again, or a second tab. */
async function cuttable({ kept, chats, tabs }: { kept: ChatStorage; chats: ChatStorage; tabs?: ErasedNews }) {
  const cut = signal(false);
  const connected = <T extends unknown[], R>(call: (...given: T) => Promise<R>) => async (...given: T) => {
    if (cut()) throw new ChatError("network", "Cut off.");
    return call(...given);
  };
  const { transport } = fakeService({ chats, answer: () => ({}) });
  const store = createChatStore({
    account: "account", device: memoryValues(), online: () => true, storage: { ...chats, write: connected(chats.write) },
    transport: { ...transport, start: connected(transport.start), listModels: async () => models.map((model) => ({ ...model, acceptsImages: true })) }, host: { openDevice: async () => kept, tabs },
  });
  await settle();
  const send = async (text: string) => {
    store.unsent.writeDraft((draft) => ({ ...draft, text }));
    store.sendDraft();
    await settle();
  };
  const messages = () => activePath(store.selected());
  const question = (text: string) => messages().find((message) => message.role === "user" && textOf(message) === text)!.id;
  const unsent = () => [Object.values(store.unsent.returned()).map(({ text }) => text), store.unsent.draft().text];
  /** Sends another wording without a connection, and stops. */
  const editInVain = async (from: string, to: string) => {
    cut.set(true);
    await store.unsent.edit(question(from), to, "m");
    await settle();
    store.engine.stop();
    await settle();
  };
  return { store, cut, send, question, unsent, editInVain, texts: () => messages().map((message) => textOf(message)) };
}
const onDevice = async (kept: ChatStorage) => (await kept.heads()).map(({ data }) => data).join();

test("a message that never arrived and was deleted does not come back", async () => {
  const [kept, chats] = [memoryStorage(), memoryStorage()];
  const { store, cut, send, question } = await cuttable({ kept, chats });
  await send("Bread");
  cut.set(true);
  await send("Butter");
  store.engine.stop();
  await store.unsent.flush();
  expect(await onDevice(kept)).toContain("Butter");
  await store.engine.erase(question("Butter"), true);
  expect(await onDevice(kept)).not.toContain("Butter");
  expect((await cuttable({ kept, chats })).unsent()).toEqual([[], ""]);
});

test("an edit that never arrived does not come back once it, or what it changes, was deleted", async () => {
  const [kept, chats] = [memoryStorage(), memoryStorage()];
  const first = await cuttable({ kept, chats });
  await first.send("Bread");
  await first.editInVain("Bread", "Rolls");
  expect(await onDevice(kept)).toContain("Rolls");
  await first.store.engine.erase(first.question("Rolls"), true);
  expect(await onDevice(kept)).not.toContain("Rolls");
  const second = await cuttable({ kept, chats });
  expect(second.unsent()).toEqual([[], ""]);
  second.store.engine.select(second.store.engine.state().conversations.find(({ messages, body }) => messages.length || body)!.id);
  await settle();
  await second.editInVain("Bread", "Buns");
  // Opened again, the edit stands in the place of its message, and goes with it.
  const third = await cuttable({ kept, chats });
  expect(third.unsent()).toEqual([["Buns"], ""]);
  third.store.engine.select(first.store.selected().id);
  await settle();
  await third.store.engine.erase(third.question("Bread"), true);
  expect(third.unsent()).toEqual([[], ""]);
  expect(await onDevice(kept)).not.toContain("Buns");
});

test("a message is not called deleted while this device still has it", async () => {
  const [kept, chats] = [memoryStorage(), memoryStorage()];
  let full = false;
  const disk: ChatStorage = {
    ...kept, write: async (record) => { if (full) throw new Error("No room."); return kept.write(record); }, remove: async (chat) => { if (full) throw new Error("No room."); return kept.remove(chat); },
  };
  const { store, send, editInVain, question, texts } = await cuttable({ kept: disk, chats });
  await send("Bread");
  await editInVain("Bread", "Rolls");
  full = true;
  const said = await store.engine.erase(question("Rolls"), true).then(() => "deleted", () => "failed");
  expect([said, texts()[0]]).toEqual(["failed", "Rolls"]);
  full = false;
  await store.engine.erase(question("Rolls"), true);
  expect(await onDevice(kept)).not.toContain("Rolls");
});

test("what else was written stays on the device when a message with a picture could not be deleted", async () => {
  const [kept, chats] = [memoryStorage(), memoryStorage()];
  let full = false;
  const disk: ChatStorage = { ...kept, write: async (record) => { if (full) throw new Error("No room."); return kept.write(record); } };
  const { store, send, editInVain, question } = await cuttable({ kept: disk, chats });
  store.unsent.writeDraft((draft) => ({ ...draft, attachments: [{ type: "image", id: "one", name: "one.png", dataUrl: "data:image/png;base64,AAAA" }] }));
  await send("Bread");
  await editInVain("Bread", "Rolls");
  store.unsent.writeDraft((draft) => ({ ...draft, text: "Butter" }));
  await store.unsent.flush();
  full = true;
  expect(await store.engine.erase(question("Rolls"), true).then(() => "deleted", () => "failed")).toBe("failed");
  full = false;
  await store.unsent.flush();
  expect(await onDevice(kept)).toContain("Butter");
});

test("a chat is not called deleted while this device still has what was written in it", async () => {
  const [kept, chats] = [memoryStorage(), memoryStorage()];
  let full = false;
  const disk: ChatStorage = { ...kept, remove: async (chat) => { if (full) throw new Error("No room."); return kept.remove(chat); } };
  const { store, send, texts, question } = await cuttable({ kept: disk, chats });
  const tried = (task: Promise<unknown>) => task.then((result) => result ?? "done", () => "failed");
  /** Deletes a chat with a draft: first in vain, so that all of it stays, and then with it. */
  const deleted = async (id: string, remove: () => Promise<unknown>) => {
    await store.unsent.flush();
    expect(await onDevice(kept)).toContain("Mine");
    full = true;
    const said = await tried(remove());
    expect([store.unsent.draft(id).text, store.engine.state().conversations.some((chat) => chat.id === id)]).toEqual(["Mine", true]);
    full = false;
    expect(await tried(remove())).toBe("done");
    await store.unsent.flush();
    expect(await onDevice(kept)).not.toContain("Mine");
    return said;
  };
  const written = async (binned = true) => {
    store.engine.create();
    await send("Bread");
    store.unsent.writeDraft((draft) => ({ ...draft, text: "Mine" }));
    const { id } = store.selected();
    if (binned) await store.engine.bin(id);
    return id;
  };
  const one = await written();
  expect(await deleted(one, () => store.remove(one))).toBe("failed");
  expect(await deleted(await written(), store.emptyBin)).toBe("left");
  expect(await deleted(await written(), store.removeAll)).toBe("left");
  // With its only message a chat goes too.
  const last = await written(false);
  const message = question("Bread");
  expect(await deleted(last, () => store.engine.erase(message, true))).toBe("failed");
  expect(texts()).toEqual([]);
});

test("what is deleted in one tab goes from the edits and drafts of another", async () => {
  const [kept, chats] = [memoryStorage(), memoryStorage()];
  const notices: ((ids: readonly string[]) => void)[] = [];
  const tab = (): ErasedNews => {
    let own: (ids: readonly string[]) => void;
    return { tell: (ids) => notices.forEach((notice) => { if (notice !== own) notice(ids); }), hear: (notice) => { own = notice; notices.push(notice); } };
  };
  const first = await cuttable({ kept, chats, tabs: tab() });
  await first.send("Bread");
  await first.editInVain("Bread", "Rolls");
  await first.send("Butter");
  first.store.engine.stop();
  await first.store.unsent.flush();
  const other = await cuttable({ kept, chats, tabs: tab() });
  other.store.engine.select(first.store.selected().id);
  await settle();
  // The later message has no place there, as the edit before it is not in the chat.
  other.store.unsent.writeDraft((draft) => ({ ...draft, text: `${draft.text}\n\nMine` }));
  expect(other.unsent()).toEqual([["Rolls"], "Butter\n\nMine"]);
  await first.store.engine.erase(first.question("Rolls"), true);
  await settle();
  expect(other.unsent()).toEqual([[], "Mine"]);
  await other.store.unsent.flush();
  expect(await onDevice(kept)).not.toContain("Rolls");
  expect(await onDevice(kept)).not.toContain("Butter");
});

test("after the connection was lost the computer waits for what another device saved", async () => {
  const storage = memoryStorage();
  const online = signal(true);
  const turns: Turn[] = [];
  let hear = () => {};
  let slow = false;
  const service = fakeService({ chats: storage, answer: (turn) => { turns.push(turn); return {}; } });
  const model = { id: "m", name: "M", fullName: "M", uncensored: false, acceptsImages: false, takesTools: true };
  const store = createChatStore({
    account: "account", device: memoryValues(), online, model: "m",
    // The list waits for changes, and does not notice that the connection is gone.
    storage: { ...storage, changes: () => new Promise(() => {}), record: async (chat, id) => { if (slow && id === "account") await new Promise<void>((resolve) => { hear = resolve; }); return storage.record(chat, id); } },
    transport: { ...service.transport, listModels: async () => [model], features: async () => ({ workspace: { maxFileBytes: 1, maxFiles: 1 } }) },
  });
  const until = async (ready: () => boolean) => { for (let tries = 0; tries < 200 && !ready(); tries++) await new Promise((resolve) => setTimeout(resolve, 5)); };
  const ask = async (text: string) => { const before = turns.length; store.engine.send({ text }, "m"); await until(() => turns.length > before); return Boolean(turns.at(-1)!.computer); };
  await until(store.canCompute);
  expect(await ask("One")).toBe(true);
  online.set(false);
  await storage.write({ chat: "account", id: "account", revision: 1, data: encode({ instructions: "", computer: false }) });
  slow = true;
  online.set(true);
  expect(await ask("Two")).toBe(false);
  hear();
  await until(() => store.settings().computer === false);
  expect([store.settings().computer, await ask("Three")]).toEqual([false, false]);
});

