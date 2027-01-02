import { expect, test } from "nsh/test";
import { filesNote, hasComputer } from "../Computer";
import { applyEvent } from "../engine/reply";
import type { AssistantMessage } from "../engine/types";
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

for (const name of ["folder_read", "document_edit"]) test(`a ${name} step survives sync as part of the answer without taking the remote computer`, async () => {
  const storage = memoryStorage();
  const message: AssistantMessage = {
    id: "answer", role: "assistant", parentId: "question", createdAt: 2, model: "m", parts: [],
    run: { id: "run", at: 2, cursor: 0, state: "open" }, responses: [{ runId: "run", model: "m" }], status: "streaming",
  };
  const pending = applyEvent(message, { cursor: 1, at: 3, event: { type: "tool", call_id: "step", name, input: name === "folder_read" ? { folder: 0, path: "note.txt" } : {} } });
  expect(hasComputer(pending)).toBe(false);
  const read = applyEvent(pending, { cursor: 2, at: 4, event: { type: "tool_output", text: "two" } });
  const done = applyEvent(read, { cursor: 3, at: 5, event: { type: "tool_result" } });
  expect(filesNote({ ...done, status: "done" })).toBe(undefined);
  const answer = applyEvent(done, { cursor: 4, at: 6, event: { type: "text", text: "Two." } });
  const chat = "folder";
  for (const record of recordsOf({
    id: chat, title: "Notes", chosen: {}, createdAt: 1, updatedAt: 6,
    messages: [
      { role: "user", id: "question", parentId: null, createdAt: 1, parts: [{ type: "text", text: "How many?" }] },
      { ...answer, status: "done", run: { ...answer.run, state: "over" } },
    ],
  })) await storage.write(record);
  const store = createChatStore({ account: "owner", device: memoryValues(), storage, selected: chat, online: () => true, transport: idleService() });
  await store.loaded;
  await store.engine.readAll([chat]);
  expect(store.messages().map(textOf)).toEqual(["How many?", "Two."]);
  const step = store.messages()[1]?.parts[0];
  expect(step?.type === "tool" && [step.name, step.state, step.output?.text]).toEqual([name, "output-available", "two"]);
  store.engine.dispose();
});
