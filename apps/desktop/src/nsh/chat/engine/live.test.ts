import { expect, test } from "nsh/test";
import { createChatEngine } from "./engine";
import { fakeService } from "./fake-service";
import { type ChatStorage, memoryValues, plainStorage } from "./storage";
import { recordsOf } from "./stored";
import { activePath, textOf } from "./tree";
import type { Conversation } from "./types";

const chat: Conversation = {
  id: "chat", title: "First", createdAt: 1, updatedAt: 1, chosen: {},
  messages: [{ role: "user", id: "q1", parentId: null, createdAt: 1, parts: [{ type: "text", text: "Question" }] }],
};

/** One storage that tells each device of the writes of all, as the service does. The first device waits for `held` before each write. */
async function devices(count: number, held: () => Promise<void> | undefined = () => undefined) {
  const shared = plainStorage(memoryValues());
  for (const record of recordsOf(chat)) await shared.write(record);
  const listeners = new Set<(chat: string) => void>();
  const told = <A extends [any, ...unknown[]], T>(task: (...args: A) => Promise<T>) => async (...args: A) => {
    const result = await task(...args);
    const id: string = typeof args[0] === "string" ? args[0] : args[0].chat;
    for (const listener of listeners) listener(id);
    return result;
  };
  const connect = (first: boolean): ChatStorage => {
    const news = new Set<string>();
    let wake = () => {};
    listeners.add((id) => { news.add(id); wake(); });
    return {
      ...shared, write: told(async (record) => { if (first) await held(); await shared.write(record); }), bin: told(shared.bin), restore: told(shared.restore), remove: told(shared.remove), erase: told(shared.erase),
      async changes() {
        if (!news.size) await new Promise<void>((resolve) => { wake = resolve; });
        const ids = [...news];
        news.clear();
        const heads = await shared.heads();
        return { changes: ids.map((id) => ({ chat: id, head: heads.find((head) => head.chat === id) })), heard: true };
      },
    };
  };
  return Promise.all(Array.from({ length: count }, async (_, at) => {
    const storage = connect(at === 0);
    const engine = createChatEngine({ transport: fakeService({ chats: storage, answer: () => ({}) }).transport, storage, account: "account", device: memoryValues(), onChange: () => {}, retryDelay: () => 1 });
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
  here!.engine.edit(activePath(here!.now()!)[1]!.id, { text: "Else" }, "m");
  await until(() => there!.now()!.messages.length === 5 && texts(here!.now()).join() === "Question,Else,Yes");
  expect(texts(there!.now())).toEqual(["Question", "More", "Yes"]);
  await here!.engine.erase(activePath(here!.now()!)[1]!.id, false);
  await until(() => Boolean(there!.now()!.messages.find(({ erased }) => erased)));
  for (const { engine } of [here!, there!]) engine.dispose();
});

test("a chat that is opened shows what this device has of it, takes in what is newer, and sends nothing before that", async () => {
  for (const reached of [true, false]) {
    const shared = plainStorage(memoryValues());
    for (const record of recordsOf(chat)) await shared.write(record);
    const before = await shared.records(["chat"]);
    const [, more] = recordsOf({ ...chat, messages: [...chat.messages, { role: "user", id: "q2", parentId: "q1", createdAt: 2, parts: [{ type: "text", text: "From the other" }] }] });
    await shared.write(more!);
    let answer = () => {};
    const slow = new Promise<void>((resolve) => { answer = resolve; });
    const storage: ChatStorage = {
      ...shared, changes: () => new Promise(() => {}),
      records: async (ids, known, here) => {
        if (here) return before;
        await slow;
        if (!reached) throw new Error("Not readable.");
        return shared.records(ids, known);
      },
    };
    const engine = createChatEngine({ transport: fakeService({ chats: storage, answer: () => ({}) }).transport, storage, account: "account", device: memoryValues(), onChange: () => {}, retryDelay: () => 1 });
    await engine.verify();
    await engine.load();
    const now = () => engine.state().conversations.find(({ id }) => id === "chat");
    engine.select("chat");
    await until(() => texts(now()).join() === "Question");
    expect(engine.send({ text: "Too early" }, "m")).toBe(false);
    // Who needs the chat whole waits for the rest.
    const whole = engine.readAll(["chat"]);
    answer();
    await whole;
    expect([texts(now()), now()!.body, now()!.behind]).toEqual(reached ? [["Question", "From the other"], undefined, undefined] : [[], "failed", undefined]);
    expect(engine.send({ text: "Now" }, "m")).toBe(reached);
    engine.dispose();
  }
});

test("a list from this device is called behind until the service is heard, or cannot be", async () => {
  for (const reached of [true, false]) {
    const shared = plainStorage(memoryValues());
    for (const record of recordsOf(chat)) await shared.write(record);
    let answer = () => {};
    const slow = new Promise<void>((resolve) => { answer = resolve; });
    let asked = 0;
    const storage: ChatStorage = { ...shared, async changes() {
      if (asked++ && reached) return new Promise(() => {});
      await slow;
      if (!reached) throw new Error("Not reached.");
      return { changes: (await shared.heads()).map((head) => ({ chat: head.chat, head })), heard: true };
    } };
    const engine = createChatEngine({ transport: fakeService({ chats: storage, answer: () => ({}) }).transport, storage, account: "account", device: memoryValues(), onChange: () => {}, retryDelay: () => 1 });
    await engine.load();
    // The channel is still checked: nothing is known yet.
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(engine.state().history.behind).toBe(true);
    await engine.verify();
    await until(() => asked > 0);
    expect(engine.state().history.behind).toBe(true);
    answer();
    await until(() => !engine.state().history.behind);
    expect(Boolean(engine.state().history.unheard)).toBe(!reached);
    engine.dispose();
  }
});

test("what was done on this device is no word of the service: the list stays behind until that comes", async () => {
  const shared = plainStorage(memoryValues());
  for (const record of recordsOf(chat)) await shared.write(record);
  let answer = () => {};
  const slow = new Promise<void>((resolve) => { answer = resolve; });
  let asked = 0;
  const storage: ChatStorage = { ...shared, async changes() {
    if (++asked === 2) await slow;
    if (asked > 2) return new Promise(() => {});
    return { changes: (await shared.heads()).map((head) => ({ chat: head.chat, head })), heard: asked > 1 };
  } };
  const engine = createChatEngine({ transport: fakeService({ chats: storage, answer: () => ({}) }).transport, storage, account: "account", device: memoryValues(), onChange: () => {}, retryDelay: () => 1 });
  await engine.load();
  await engine.verify();
  await until(() => asked > 1);
  expect(engine.state().history.behind).toBe(true);
  answer();
  await until(() => !engine.state().history.behind);
  engine.dispose();
});

test("a list that this device cannot open is read from the service, and nothing of it is called unreadable", async () => {
  const storage = plainStorage(memoryValues());
  for (const record of recordsOf(chat)) await storage.write(record);
  // As after a change of the account key, until the service has given the chats' keys for the new one.
  const heads = async (here?: boolean) => (await storage.heads()).map((head) => here ? { ...head, data: "" } : head);
  const engine = createChatEngine({ transport: fakeService({ chats: storage, answer: () => ({}) }).transport, storage: { ...storage, heads }, account: "account", device: memoryValues(), onChange: () => {} });
  await engine.load();
  const { conversations, history } = engine.state();
  expect([conversations.some(({ id }) => id === "chat"), history.unreadable]).toEqual([true, 0]);
  engine.dispose();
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

test("what another device changed is kept when its news and a change here wait for the same write", async () => {
  let held: Promise<void> | undefined;
  const [here, there] = await devices(2, () => held);
  const memory = (id: string) => ({ id, text: id, createdAt: 1 });
  const state = ({ engine }: NonNullable<typeof here>) => {
    const { settings, projects } = engine.state();
    return [settings.memories?.map(({ id }) => id).join(), projects[0]?.name, projects[0]?.instructions].join("|");
  };
  const both = (what: string) => until(() => [here!, there!].every((device) => state(device) === what));
  /** Behind a write that takes long, `here` gets the news of `theirs` first, and does `ours` before it can read them. */
  const crossing = async (theirs: () => unknown, ours: () => unknown) => {
    let go = () => {};
    held = new Promise((resolve) => { go = resolve; });
    here!.engine.rename("chat", String(theirs));
    await theirs();
    await there!.engine.saved();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const done = ours();
    held = undefined;
    go();
    await done;
    await here!.engine.saved();
  };

  here!.engine.setMemory({ memories: [memory("a"), memory("b")] });
  const seen = await here!.engine.saveProject({ name: "Kitchen", instructions: "", files: [] });
  await both("a,b|Kitchen|");
  await crossing(() => there!.engine.setMemory({ memories: [memory("b"), memory("c")] }), () => here!.engine.setMemory({ memories: [memory("a"), memory("b"), memory("d")] }));
  await both("b,d,c|Kitchen|");
  await crossing(() => there!.engine.saveProject({ name: "New kitchen", instructions: "", files: [] }, seen), () => here!.engine.saveProject({ name: "Kitchen", instructions: "Metric.", files: [] }, seen));
  await both("b,d,c|New kitchen|Metric.");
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
