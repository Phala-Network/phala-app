import { expect, test } from "nsh/test";
import { createChatEngine } from "./engine";
import { idleService } from "./fake-service";
import { memoryStorage, memoryValues } from "./storage";
import { decode, encode, recordsOf } from "./stored";
import type { Conversation } from "./types";

const transport = idleService();
const chat: Conversation = {
  id: "one", title: "One", createdAt: 1, updatedAt: 1, chosen: {}, pinned: true,
  messages: [{ role: "user", id: "m", parentId: null, createdAt: 1, parts: [{ type: "text", text: "hi" }] }],
};

test("an archived chat is so on every device, until something is sent in it", async () => {
  const storage = memoryStorage();
  for (const record of recordsOf(chat)) await storage.write(record);
  const open = async () => {
    const engine = createChatEngine({ transport, storage, account: "account", device: memoryValues(), onChange: () => {} });
    await engine.load();
    await engine.verify();
    return { engine, one: () => engine.state().conversations.find(({ id }) => id === "one")! };
  };
  const first = await open();
  first.engine.select("one");
  await first.engine.readAll(["one"]);
  first.engine.archive("one", true);
  await first.engine.saved();
  expect(first.engine.state().selectedId).not.toBe("one");

  const second = await open();
  expect([second.one().archived, second.one().pinned]).toEqual([true, undefined]);
  second.engine.select("one");
  await second.engine.readAll(["one"]);
  expect(second.engine.send({ text: "more" }, "m")).toBe(true);
  await second.engine.saved();
  expect((await open()).one().archived).toBe(undefined);
});

test("archiving keeps what a newer version of the app stored with the chat", async () => {
  const storage = memoryStorage();
  const [message, head] = recordsOf(chat);
  await storage.write(message!);
  await storage.write({ ...head!, data: encode({ ...decode<object>(head!.data), later: "kept" }) });
  const engine = createChatEngine({ transport, storage, account: "account", device: memoryValues(), onChange: () => {} });
  await engine.load();
  engine.archive("one", true);
  await engine.saved();
  expect(decode<object>((await storage.record("one", "one"))!.data)).toMatchObject({ archived: true, later: "kept" });
});
