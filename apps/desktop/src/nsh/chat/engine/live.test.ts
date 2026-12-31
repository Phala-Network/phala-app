import { expect, test } from "nsh/test";
import { createChatEngine } from "./engine";
import { idleService } from "./idle-service";
import { type ChatStorage, type HeadChange, memoryValues, plainStorage } from "./storage";
import { decode, encode, encodeMessage, recordsOf } from "./stored";
import { activePath, textOf } from "./tree";
import type { Conversation, Message } from "./types";

/** Stores what comes with a run, and a reply of one word with it, as the service does. */
const answering = (storage: ChatStorage) => idleService({
  async start({ id, model, store }) {
    const { chat, records, reply } = store!;
    const over: Message = {
      role: "assistant", id: reply.id, parentId: reply.parentId, createdAt: reply.createdAt, model, status: "done", responses: [],
      parts: [{ type: "text", text: "Yes" }], run: { id, cursor: 2, at: 1, state: "over" },
    };
    for (const record of [...records, { chat, id: reply.id, revision: reply.baseRevision + 1, data: encodeMessage(over) }]) await storage.write(record);
    return { created: true, startedAt: 1 };
  },
  async *follow() {
    yield { cursor: 2, at: 1, event: { type: "end", state: "done" } };
  },
});
const chat: Conversation = {
  id: "chat", title: "First", createdAt: 1, updatedAt: 1, chosen: {},
  messages: [{ role: "user", id: "q1", parentId: null, createdAt: 1, parts: [{ type: "text", text: "Question" }] }],
};

/** One storage that tells each device of the writes of all, as the service does. */
async function devices(count: number) {
  const shared = plainStorage(memoryValues());
  for (const record of recordsOf(chat)) await shared.write(record);
  const listeners = new Set<(chat: string) => void>();
  const told = <A extends [any, ...unknown[]], T>(task: (...args: A) => Promise<T>) => async (...args: A) => {
    const result = await task(...args);
    const id: string = typeof args[0] === "string" ? args[0] : args[0].chat;
    for (const listener of listeners) listener(id);
    return result;
  };
  const connect = (): ChatStorage => {
    const news = new Set<string>();
    let wake = () => {};
    listeners.add((id) => { news.add(id); wake(); });
    return {
      ...shared, write: told(shared.write), bin: told(shared.bin), restore: told(shared.restore), remove: told(shared.remove), erase: told(shared.erase),
      async changes() {
        if (!news.size) await new Promise<void>((resolve) => { wake = resolve; });
        const ids = [...news];
        news.clear();
        const heads = await shared.heads();
        return ids.map((id) => ({ chat: id, head: heads.find((head) => head.chat === id) }));
      },
    };
  };
  return Promise.all(Array.from({ length: count }, async () => {
    const storage = connect();
    const engine = createChatEngine({ transport: answering(storage), storage, account: "account", device: memoryValues(), onChange: () => {}, retryDelay: () => 1 });
    await engine.verify();
    await engine.load();
    return { engine, now: (id = "chat") => engine.state().conversations.find((each) => each.id === id), id: () => engine.state().selectedId };
  }));
}
const until = async (what: () => boolean) => {
  for (let tries = 0; !what(); tries++) {
    if (tries > 200) throw new Error(`Never happened: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};
const texts = (conversation: Conversation | undefined) => conversation ? activePath(conversation).map(textOf) : [];

test("what one device writes shows in the chat that is open on another", async () => {
  const [here, there] = await devices(2);
  for (const { engine } of [here!, there!]) {
    engine.select("chat");
    await engine.readAll(["chat"]);
  }
  here!.engine.send({ text: "More" }, "m");
  await until(() => texts(there!.now()).join() === "Question,More,Yes");
  // Nobody has to be told of a reply that was read on the other device.
  expect(there!.now()!.unread).toBe(undefined);
  // Another version does not take the place of the one that is being read.
  here!.engine.edit(activePath(here!.now()!)[1]!.id, "Else", "m");
  await until(() => there!.now()!.messages.length === 5 && texts(here!.now()).join() === "Question,Else,Yes");
  expect(texts(there!.now())).toEqual(["Question", "More", "Yes"]);
  await here!.engine.erase(activePath(here!.now()!)[1]!.id, false);
  await until(() => Boolean(there!.now()!.messages.find(({ erased }) => erased)));
  for (const { engine } of [here!, there!]) engine.dispose();
});

test("a chat that is read again has nothing of a message that another device deleted", async () => {
  const [here, there] = await devices(2);
  await there!.engine.refresh("chat");
  expect(texts(there!.now())).toEqual(["Question"]);
  here!.engine.select("chat");
  await here!.engine.readAll(["chat"]);
  here!.engine.send({ text: "More" }, "m");
  await until(() => texts(here!.now()).join() === "Question,More,Yes");
  await here!.engine.saved();
  await here!.engine.erase(activePath(here!.now()!)[1]!.id, false);
  // Without waiting for the news of it.
  await there!.engine.refresh("chat");
  expect(there!.now()!.messages.map(({ erased }) => Boolean(erased))).toEqual([false, true, false]);
  for (const { engine } of [here!, there!]) engine.dispose();
});

test("new, renamed, binned and deleted chats, and the settings, show on another device", async () => {
  const [here, there] = await devices(2);
  await there!.engine.readAll(["chat"]);
  here!.engine.create();
  here!.engine.send({ text: "Hello" }, "m");
  const id = here!.id();
  await until(() => there!.now(id)?.title === "Hello");
  // Its messages wait until it is opened.
  expect(there!.now(id)!.body).toBe("absent");
  there!.engine.select(id);
  await until(() => texts(there!.now(id)).join() === "Hello,Yes");
  here!.engine.rename("chat", "Renamed");
  await until(() => there!.now()!.title === "Renamed");
  here!.engine.setInstructions("Be brief.");
  await until(() => there!.engine.state().settings.instructions === "Be brief.");
  here!.engine.bin("chat");
  await until(() => Boolean(there!.now()?.binnedUntil));
  here!.engine.emptyBin();
  await until(() => !there!.now());
  for (const { engine } of [here!, there!]) engine.dispose();
});

test("an import shows each chat once, here and on another device", async () => {
  const [here, there] = await devices(2);
  const chats = Array.from({ length: 8 }, (_, at): Conversation => ({ ...chat, id: `c${at}`, title: `Imported ${at}` }));
  await here!.engine.importChats(chats, [], new AbortController().signal, () => {});
  const listed = ({ engine }: NonNullable<typeof here>) => engine.state().conversations.filter(({ title }) => title.startsWith("Imported")).map(({ id }) => id).sort();
  await until(() => listed(there!).length >= chats.length);
  for (const device of [here!, there!]) expect(listed(device)).toEqual(chats.map(({ id }) => id));
  for (const { engine } of [here!, there!]) engine.dispose();
});

test("a reply that was saved while its chat was read is there all the same, and is followed", async () => {
  const running: Message = {
    role: "assistant", id: "a1", parentId: "q1", createdAt: 2, model: "m", status: "streaming", responses: [{ runId: "run", model: "m" }],
    parts: [{ type: "text", text: "Yes" }], run: { id: "run", cursor: 1, at: 1, state: "open" },
  };
  const live = async (taken: boolean) => {
    const storage = plainStorage(memoryValues());
    const [question, head] = recordsOf(chat);
    const unfinished = { ...head!, data: encode({ ...decode<object>(head!.data), unfinished: true }) };
    await storage.write(question!);
    await storage.write(taken ? head! : unfinished);
    let tell = (_: HeadChange[]) => {};
    let missing = false;
    const engine = createChatEngine({
      storage: {
        ...storage,
        // The service leaves out a record that is saved again just then. Its next answer has it.
        async records(...asked) {
          const records = await storage.records(...asked);
          if (!missing) return records;
          missing = false;
          return records.filter(({ id }) => id !== running.id);
        },
        changes: () => new Promise((resolve) => { tell = resolve; }),
      },
      transport: idleService({
        async *follow() {
          yield { cursor: 2, at: 2, event: { type: "text", text: ", of course" } };
          await new Promise(() => {});
        },
      }),
      account: "account", device: memoryValues(), onChange: () => {}, retryDelay: () => 1,
    });
    const now = () => engine.state().conversations.find(({ id }) => id === "chat");
    const start = async () => {
      await storage.write({ chat: "chat", id: running.id, revision: 1, data: encodeMessage(running) });
      missing = true;
    };
    await engine.verify();
    if (!taken) await start();
    await engine.load();
    engine.select("chat");
    await engine.readAll(["chat"]);
    if (taken) {
      // Another device asks while the chat is open here.
      await start();
      const next = { ...unfinished, revision: 2 };
      await storage.write(next);
      tell([{ chat: "chat", head: next }]);
    }
    await until(() => texts(now()).join() === "Question,Yes, of course");
    engine.dispose();
  };
  await live(false);
  await live(true);
});
