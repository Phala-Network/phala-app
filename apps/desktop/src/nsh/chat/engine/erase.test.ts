import { expect, test } from "nsh/test";
import { createChatEngine } from "./engine";
import { idleService } from "./fake-service";
import { type ChatStorage, memoryValues, plainStorage } from "./storage";
import { decode, encode, encodeMessage, recordsOf } from "./stored";
import { activePath, shellOf, textOf, versionsOf } from "./tree";
import { ChatError, type Conversation, type Message, type MessagePart } from "./types";
import { contextOf } from "./wire";
import { offered } from "./trial";

// Each of them still works for when it is offered again.
for (const way of Object.keys(offered) as (keyof typeof offered)[]) offered[way] = true;

const transport = idleService();
const user = (id: string, parentId: string | null, createdAt: number, ...parts: MessagePart[]): Message =>
  ({ role: "user", id, parentId, createdAt, parts: [...parts, { type: "text", text: `Question ${id}` }] });
const reply = (id: string, parentId: string, createdAt: number): Message => ({
  role: "assistant", id, parentId, createdAt, model: "m", status: "done", parts: [{ type: "text", text: `Answer ${id}` }], responses: [],
  run: { id: `run-${id}`, cursor: 1, at: 1, state: "over" }, verification: { state: "verified" },
} as Message);
const image: MessagePart = { type: "image", id: "picture", name: "a.png", dataUrl: "" };

/** One question in two versions with the same image, and more after the second. */
const chat: Conversation = {
  id: "chat", title: "Question q1", createdAt: 1, updatedAt: 1, chosen: {},
  messages: [user("q1", null, 1, image), reply("a1", "q1", 2), user("q1b", null, 3, image), reply("a1b", "q1b", 4), user("q2", "a1b", 5), reply("a2", "q2", 6)],
};

async function saved(wrap: (storage: ChatStorage) => ChatStorage = (storage) => storage, onErase?: () => Promise<void>) {
  const values = memoryValues();
  const storage = plainStorage(values);
  for (const record of recordsOf(chat)) await storage.write(record);
  await storage.writeBlob("chat", "picture", "data:image/png;base64,AA==");
  const summary = (id: string, parentId: string) => storage.write({ chat: "chat", id, revision: 1, data: encodeMessage({ ...reply(id, parentId, 9), compaction: true } as Message) });
  await summary("early", "a1b");
  await summary("late", "a2");
  const open = async () => {
    const engine = createChatEngine({ transport, storage: wrap(storage), account: "account", device: memoryValues(), onErase, onChange: () => {} });
    await engine.load();
    engine.select("chat");
    await engine.readAll(["chat"]);
    return { engine, now: () => engine.state().conversations.find(({ id }) => id === "chat")! };
  };
  const everything = async () => JSON.stringify(await Promise.all((await values.keys()).map((key) => values.getItem(key))));
  return { storage, open, everything };
}
const shown = (conversation: Conversation) => activePath(conversation).map(({ id, erased }) => erased ? "deleted" : id);

test("deleting one message leaves nothing of it but its place, on every device", async () => {
  const { storage, open, everything } = await saved();
  const { engine, now } = await open();
  await engine.erase("q2", false);
  await engine.saved();
  expect(shown(now())).toEqual(["q1b", "a1b", "deleted", "a2"]);
  expect(decode((await storage.record("chat", "q2"))!.data)).toEqual({ role: "user", id: "q2", parentId: "a1b", createdAt: 5, erased: true });
  expect((await everything()).includes("Question q2")).toBe(false);
  // The summary up to it is gone, the one before it stays, and neither is a message.
  expect([await storage.record("chat", "late"), Boolean(await storage.record("chat", "early"))]).toEqual([undefined, true]);
  const other = await open();
  expect(shown(other.now())).toEqual(["q1b", "a1b", "deleted", "a2"]);
  expect(contextOf({ messages: activePath(other.now()) }).map(({ role }) => role)).toEqual(["user", "assistant", "assistant"]);
  // With its last follower gone, its place is not needed any more.
  await other.engine.erase("a2", false);
  expect(shown(other.now())).toEqual(["q1b", "a1b"]);
});

test("the title stays while the question that it is about does, and then is that of the next one", async () => {
  const { open } = await saved();
  const { engine, now } = await open();
  engine.select("chat");
  // The other version has a reply, which stays in view under the place of its question.
  await engine.erase("q1b", false);
  expect([shown(now()).slice(0, 2), now().title]).toEqual([["deleted", "a1b"], "Question q1"]);
  await engine.erase("q1", false);
  expect(now().title).toBe("Question q2");
  await engine.erase("q2", false);
  expect(now().title).toBe("New chat");
  await engine.saved();
  const other = await open();
  expect(other.now().title).toBe("New chat");
  for (const each of [engine, other.engine]) each.dispose();
});

test("a message that another device brings back while it is being deleted here stays", async () => {
  let between = async () => {};
  const { storage, open } = await saved(undefined, () => between());
  const before = (await storage.record("chat", "q2"))!;
  const { engine, now } = await open();
  between = async () => {
    await storage.write({ ...before, revision: 3 });
    await engine.refresh("chat");
  };
  await engine.erase("q2", false);
  await engine.saved();
  expect([shown(now()), (await storage.record("chat", "q2"))!.data]).toEqual([["q1b", "a1b", "q2", "a2"], before.data]);
});

test("what is saved while a message is being deleted does not bring it back", async () => {
  let between = async () => {};
  const { storage, open } = await saved(undefined, () => between());
  const { engine, now } = await open();
  between = async () => {
    engine.rename("chat", "Renamed");
    await engine.saved();
  };
  await engine.erase("q2", false);
  await engine.saved();
  const stored = (await storage.record("chat", "q2"))!;
  expect([shown(now()), stored.revision, decode<Message>(stored.data).erased, now().title]).toEqual([["q1b", "a1b", "deleted", "a2"], 2, true, "Renamed"]);
});

/** Saving the first message of a copy failed, possibly after it arrived. */
async function unsavedCopy(arrived: boolean, onErase?: () => Promise<void>, sync?: ChatStorage["sync"]) {
  let fail = true;
  const { storage, open } = await saved((storage) => ({
    ...storage, sync,
    async write(record) {
      if (!fail || record.chat === chat.id) return storage.write(record);
      fail = false;
      if (arrived) await storage.write(record);
      throw new ChatError("network", "No answer.");
    },
  }), onErase);
  const { engine } = await open();
  // Copy the version without a summary, so only the messages are waiting to be saved.
  engine.switchVersion("q1b", -1);
  engine.branch("a1", "Copy");
  await engine.saved();
  const id = engine.state().selectedId;
  const first = () => engine.state().conversations.find((one) => one.id === id)?.messages[0];
  const message = first();
  if (!message || id === chat.id) throw new Error("Missing copy.");
  expect(Boolean(await storage.record(id, message.id))).toBe(arrived);
  return { engine, storage, id, first, message };
}

test("a save while an unsaved message is being deleted cannot write it back", async () => {
  const { engine, storage, id, first, message } = await unsavedCopy(false, async () => {
    engine.rename(id, "Renamed");
    await engine.saved();
    expect(await storage.record(id, message.id)).toBe(undefined);
  });
  await engine.erase(message.id, false);
  await engine.saved();
  expect([first()?.erased, (await storage.record(id, message.id))?.data]).toEqual([true, encodeMessage(shellOf(message))]);
  engine.dispose();
});

test("leaving a chat during an offline deletion keeps the deletion when the connection returns", async () => {
  let offline = false;
  const { engine, storage, id, message } = await unsavedCopy(true, async () => {
    engine.select(chat.id);
    offline = false;
    await engine.refresh(id);
  }, async () => {
    if (offline) throw new ChatError("network", "Offline.");
  });
  offline = true;
  await engine.erase(message.id, true);
  await engine.saved();
  expect((await storage.record(id, message.id))?.data).toBe(encodeMessage(shellOf(message)));
  engine.dispose();
});

test("after a lost answer, another device can delete and bring back the message", async () => {
  const { engine, storage, id, first, message } = await unsavedCopy(true);
  const record = { chat: id, id: message.id, revision: 2, data: encodeMessage(shellOf(message)) };
  await storage.erase(id, { messages: [record], images: [], compactions: [] });
  await engine.refresh(id);
  expect(first()?.erased).toBe(true);
  await storage.write({ ...record, revision: 3, data: encodeMessage(message) });
  await engine.refresh(id);
  engine.rename(id, "Renamed");
  await engine.saved();
  expect([first()?.erased, (await storage.record(id, message.id))?.data]).toEqual([undefined, encodeMessage(message)]);
  engine.dispose();
});

test("deleting all that follows, and what the versions of a message share", async () => {
  const { storage, open } = await saved();
  const { engine, now } = await open();
  await engine.erase("q1b", true);
  await engine.saved();
  expect([shown(now()), versionsOf(now(), now().messages[0]!).length]).toEqual([["q1", "a1"], 1]);
  expect(Boolean(await storage.readBlob("chat", "picture"))).toBe(true);
  await engine.erase("q1", false);
  await engine.saved();
  expect([Boolean(await storage.readBlob("chat", "picture")), now().title.includes("Question")]).toEqual([false, false]);
  await engine.erase("a1", false);
  await engine.saved();
  // With nothing left it is in the bin, and no more: nobody said that it is to go for good.
  expect([Boolean(now().binnedUntil), now().messages.filter(({ erased }) => !erased), (await storage.heads()).map(({ binnedUntil }) => Boolean(binnedUntil))]).toEqual([true, [], [true]]);
});

test("a message that another device added meanwhile is not deleted with those the user was asked about, and one that cannot be deleted stays", async () => {
  let before = async () => {};
  const { storage, open, everything } = await saved((storage) => ({ ...storage, erase: async (id, erased) => { await before(); return storage.erase(id, erased); } }));
  const { engine, now } = await open();
  before = () => Promise.reject(new ChatError("network", "None."));
  await expect(engine.erase("q2", true)).rejects.toThrow();
  expect(shown(now())).toEqual(["q1b", "a1b", "q2", "a2"]);
  before = async () => {
    await storage.write({ chat: "chat", id: "q3", revision: 1, data: encode(user("q3", "a2", 7)) });
    before = async () => {};
    throw new ChatError("conflict", "The chat was changed.");
  };
  await expect(engine.erase("q2", true)).rejects.toMatchObject({ kind: "conflict" });
  await engine.saved();
  // It shows by now, so the next question is about it too.
  expect(shown(now())).toEqual(["q1b", "a1b", "q2", "a2", "q3"]);
  await engine.erase("q2", true);
  await engine.saved();
  expect([shown(now()), now().messages.map(textOf).includes("Question q2")]).toEqual([["q1b", "a1b"], false]);
  expect(/Question q[23]|Answer a2/.test(await everything())).toBe(false);
});

test("after a document changes, each deletion question covers only the chat as shown then", async () => {
  let state = 1;
  const { storage, open } = await saved((storage) => ({
    ...storage,
    heads: async () => (await storage.heads()).map((head) => ({ ...head, state })),
    async erase(id, erased) {
      if (erased.state !== state) throw new ChatError("conflict", "The chat was changed.");
      return storage.erase(id, erased);
    },
  }));
  const { engine, now } = await open();
  const first = engine.askedMessage("q2");
  const document = { role: "document", id: "doc", from: "a2", session: "s", text: "Kept" };
  await storage.write({ chat: "chat", id: "doc", revision: 1, data: encode(document) });
  state++;
  await expect(engine.erase(first, true)).rejects.toMatchObject({ kind: "conflict" });
  const second = engine.askedMessage("q2");
  expect(second.state).toBe(state);
  // A new question arrives while this confirmation is on screen.
  await storage.write({ chat: "chat", id: "q3", revision: 1, data: encode(user("q3", "a2", 7)) });
  state++;
  await engine.refresh("chat");
  await expect(engine.erase(second, true)).rejects.toMatchObject({ kind: "conflict" });
  expect(shown(now())).toEqual(["q1b", "a1b", "q2", "a2", "q3"]);
  await engine.erase(engine.askedMessage("q2"), true);
  await engine.saved();
  expect(shown(now())).toEqual(["q1b", "a1b"]);
  expect((await storage.record("chat", "doc"))?.data).toBe(encode(document));
  engine.dispose();
});
