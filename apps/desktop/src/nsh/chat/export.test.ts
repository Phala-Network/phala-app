import { expect, open, test } from "nsh/test";
import { type ChatStorage, memoryStorage, memoryValues, plainStorage } from "./engine/storage";
import { createChatEngine } from "./engine/engine";
import { idleService } from "./engine/fake-service";
import { prepareExport } from "./dialogs";
import { encode, recordsOf } from "./engine/stored";
import { ChatError, type Conversation, type Message, type WholeProject } from "./engine/types";
import { createChatStore } from "./store";

const ACCOUNT = "redpill-demo";
const newer = JSON.stringify({ version: 99, value: { other: 1 } });
const chat = (id: string, title: string): Conversation =>
  ({ id, title, createdAt: 1, updatedAt: 1, chosen: {}, messages: [{ role: "user", id: `${id}0`, parentId: null, createdAt: 1, parts: [{ type: "text", text: "Hello" }] }] });

test("what cannot be exported is named before anything is", async () => {
  const values = memoryValues();
  const prefix = `demo.chats6.${ACCOUNT}.`;
  const storage = plainStorage(values, prefix);
  for (const one of ["Whole", "Half"]) for (const record of recordsOf(chat(one.toLowerCase(), one))) await storage.write(record);
  await storage.write({ chat: "half", id: "half0", revision: 2, data: newer });
  await storage.write({ chat: "gone", id: "gone", revision: 1, data: newer });
  await storage.write({ chat: ACCOUNT, id: ACCOUNT, revision: 1, data: newer });
  await storage.write({ chat: "sea", id: "sea", revision: 1, data: encode({ kind: "project", name: "Sea", instructions: "", createdAt: 1, files: [{ id: "f", name: "tides.txt", mediaType: "text/plain", size: 1, textSize: 1 }] }) });
  const app = await open("./demo/Bare.tsx", { platform: "web", width: 1280, height: 800, storage: { ...Object.fromEntries(await values.entriesOf("")), [`demo.seeded.${prefix}`]: "1" } });
  await app.waitFor("label:/^Account: /", { timeout: 20_000 });
  await app.press("label:/^Account: /");
  await app.waitFor("text:Settings");
  await app.press("text:Settings");
  await app.press("role:tab[Privacy and security]");
  await app.press("label:Export");
  await app.waitFor("text:Not everything can be exported");
  const told = app.texts().find((text) => text.includes("not be read: Half"))!;
  expect(told.split("\n\n")).toEqual([
    "These chats could not be read: Half.", "1 saved entry cannot be read here. It is kept as it is.",
    "These files of projects could not be read: tides.txt.", "Your instructions and what is remembered could not be read.",
  ]);
  await app.press("label:Export the rest");
  await app.waitUntil(() => !app.texts().includes("Not everything can be exported"));
}, 60_000);

test("a chat that a newer version stores meanwhile counts as unreadable, until it is deleted or can be read", async () => {
  const head = { chat: "a", id: "a", revision: 1, data: newer };
  const readable = { ...head, revision: 2, data: recordsOf(chat("a", "A")).at(-1)!.data };
  const news = [[{ chat: "a", head }, { chat: "b", head: { ...head, chat: "b", id: "b" } }], [{ chat: "a", head: readable }], [{ chat: "b" }]];
  const counts: number[] = [];
  const storage = { ...memoryStorage(), changes: async () => {
    counts.push(engine.state().history.unreadable);
    const changes = news.shift();
    return changes ? { changes, heard: true } : new Promise<never>(() => {});
  } };
  const engine = createChatEngine({ transport: idleService(), storage, account: "account", device: memoryValues(), onChange: () => {} });
  await Promise.all([engine.verify(), engine.load()]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(counts).toEqual([0, 2, 1, 0]);
  engine.dispose();
});

interface Saved { settings: { instructions: string }; conversations: Conversation[]; projects: WholeProject[] }
async function exported(storage: ChatStorage, before: (store: ReturnType<typeof createChatStore>) => Promise<void> = async () => {}) {
  const store = createChatStore({ account: "account", storage, device: memoryValues(), transport: idleService(), online: () => true });
  await store.loaded;
  await before(store);
  const whole = (await prepareExport(store))!;
  store.engine.dispose();
  const saved: Saved = JSON.parse(whole.content);
  return { gaps: whole.gaps, saved, chats: saved.conversations.map(({ title, messages }) => [title, messages.length]).sort() };
}

test("the file has what is stored now, also what another device wrote since, and nothing that is out of date", async () => {
  const storage = memoryStorage();
  for (const id of ["a", "b"]) for (const record of recordsOf(chat(id, id.toUpperCase()))) await storage.write(record);
  await storage.write({ chat: "account", id: "account", revision: 1, data: encode({ instructions: "Old ones." }) });
  const since = async (store: ReturnType<typeof createChatStore>) => {
    await store.engine.readAll();
    // Nothing tells this device of it.
    await storage.write({ chat: "a", id: "a1", revision: 1, data: encode({ role: "user", id: "a1", parentId: "a0", createdAt: 2, parts: [{ type: "text", text: "More" }] }) });
    for (const record of recordsOf(chat("c", "C"))) await storage.write(record);
  };
  const whole = await exported(storage, since);
  expect([whole.gaps, whole.chats, whole.saved.settings.instructions]).toEqual([[], [["A", 2], ["B", 1], ["C", 1]], "Old ones."]);

  // Settings of a newer version came while the old ones were shown, and a service that cannot be asked is said.
  const newerSettings = await exported(storage, async () => { await storage.write({ chat: "account", id: "account", revision: 2, data: newer }); });
  expect([newerSettings.gaps, newerSettings.saved.settings.instructions]).toEqual([["Your instructions and what is remembered could not be read."], ""]);
  const offline = await exported({ ...storage, sync: () => Promise.reject(new ChatError("network", "None.")) });
  expect(offline.gaps[0]).toBe("The service could not be asked. Chats and messages from other devices may be missing.");
});

test("files that a model made, entries of a later kind and a chat without its messages are named, and none is taken for all there is", async () => {
  const storage = memoryStorage();
  const given: Message = { role: "assistant", id: "r", parentId: "a0", createdAt: 2, model: "m", status: "done", responses: [], run: { id: "r", cursor: 0, at: 1, state: "over" }, parts: [{ type: "tool", callId: "c", name: "give_file", state: "output-available", input: {}, output: { file: { blob: "x", name: "sum.py", size: 3 } } }] };
  const whole = chat("a", "A");
  for (const record of recordsOf({ ...whole, messages: [...whole.messages, given] })) await storage.write(record);
  await storage.write(recordsOf(chat("empty", "Empty")).at(-1)!);
  await storage.write({ chat: "later", id: "later", revision: 1, data: encode({ kind: "later" }) });
  const { gaps, chats } = await exported(storage);
  expect([gaps, chats]).toEqual([[
    "These chats could not be read: Empty.", "1 saved entry cannot be read here. It is kept as it is.", "These files that a model made are not in the file: sum.py. Save them from their chats.",
  ], [["A", 2]]]);
});
