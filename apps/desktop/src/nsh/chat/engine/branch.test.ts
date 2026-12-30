import { expect, test } from "nsh/test";
import { createChatEngine } from "./engine";
import { memoryStorage, memoryValues } from "./storage";
import { recordsOf } from "./stored";
import { activePath, attachmentsOf, textOf } from "./tree";
import { ChatError, type ChatTransport, type Conversation } from "./types";

const transport: ChatTransport = {
  verify: async () => {}, listModels: async () => [], features: async () => ({}), transcribe: async () => ({ text: "" }), check: async () => ({ state: "verified" }),
  start: () => Promise.reject(new ChatError("network", "None.")), follow: () => { throw new ChatError("network", "None."); }, cancel: async () => {},
};
const PICTURE = "data:image/png;base64,AA==";
const reply = (id: string, parentId: string) => ({
  role: "assistant" as const, id, parentId, createdAt: 2, model: "m", status: "done" as const, parts: [{ type: "text" as const, text: id }], responses: [],
  run: { id: `run-${id}`, cursor: 1, at: 1, state: "over" as const }, verification: { state: "verified" as const },
});
const chat: Conversation = {
  id: "chat", title: "Bread", createdAt: 1, updatedAt: 1, chosen: { q1: "a1" },
  messages: [
    { role: "user", id: "q1", parentId: null, createdAt: 1, parts: [{ type: "image", id: "picture", name: "a.png", dataUrl: "" }, { type: "text", text: "q1" }] },
    reply("a1", "q1"), reply("other", "q1"),
    { role: "user", id: "q2", parentId: "a1", createdAt: 3, parts: [{ type: "text", text: "q2" }] }, reply("a2", "q2"),
  ],
};

test("a new chat from a reply has its own copy of what led there, and outlives the first chat", async () => {
  const storage = memoryStorage();
  for (const record of recordsOf(chat)) await storage.write(record);
  await storage.writeBlob("chat", "picture", PICTURE);
  const open = async () => {
    const engine = createChatEngine({ transport, storage, account: "account", device: memoryValues(), onChange: () => {} });
    await engine.load();
    await engine.readAll();
    return { engine, titled: (title: string) => engine.state().conversations.find((conversation) => conversation.title === title) };
  };
  const { engine } = await open();
  engine.select("chat");
  await engine.readAll();
  engine.branch("a1", "Branch: Bread");
  await engine.saved();
  expect(engine.state().selectedId === "chat").toBe(false);
  engine.remove("chat");
  await engine.saved();

  const other = await open();
  const copy = other.titled("Branch: Bread")!;
  const path = activePath(copy);
  expect([other.titled("Bread"), path.map(textOf), copy.messages.length]).toEqual([undefined, ["q1", "a1"], 2]);
  const [image] = attachmentsOf(path[0]!);
  expect([image?.type === "image" && image.dataUrl, path.some(({ id }) => ["q1", "a1"].includes(id))]).toEqual([PICTURE, false]);
  expect(path[1]!.role === "assistant" && path[1]!.verification?.state).toBe("verified");
});
