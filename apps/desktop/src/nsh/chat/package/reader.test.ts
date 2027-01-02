import { expect, test } from "nsh/test";
import { idleService } from "../engine/fake-service";
import { memoryStorage, memoryValues } from "../engine/storage";
import { encode, recordsOf } from "../engine/stored";
import { textOf } from "../engine/tree";
import { createChatStore } from "../store";
import { usesComputer } from "./computer";
import { editsDocuments } from "./documents";

test("a package reads and backs up a chat with a document even without its editor", async () => {
  const storage = memoryStorage();
  const chat = "chat";
  for (const record of recordsOf({
    id: chat, title: "Letter", chosen: {}, createdAt: 1, updatedAt: 1,
    messages: [{ role: "user", id: "question", parentId: null, createdAt: 1, parts: [{ type: "text", text: "Hello" }] }],
  })) await storage.write(record);
  const value = { role: "document", id: "letter", from: "question", session: "first", text: "Dear reader" } as const;
  await storage.write({ chat, id: value.id, revision: 1, data: encode(value) });
  const store = createChatStore({
    account: "owner", device: memoryValues(), storage, selected: chat, online: () => true,
    transport: idleService({ features: async () => ({ documents: {}, workspace: { maxFileBytes: 1000, maxFiles: 2 } }) }),
  });
  await store.loaded;
  await store.connect();
  await store.engine.readAll([chat]);
  expect(store.messages().map(textOf)).toEqual(["Hello"]);
  expect(Boolean(store.features().workspace)).toBe(usesComputer);
  expect(store.engine.documents.writable()).toBe(editsDocuments);
  const backup = await store.beside.withDocuments([store.selected()]);
  expect(backup.chats[0]?.documents).toEqual([value]);
  expect([backup.unread.size, backup.missed]).toEqual([0, false]);
  store.engine.dispose();
});
