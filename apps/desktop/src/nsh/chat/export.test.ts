import { expect, open, test } from "nsh/test";
import { memoryStorage, memoryValues, plainStorage } from "./engine/storage";
import { createChatEngine } from "./engine/engine";
import { idleService } from "./engine/fake-service";
import { encode, recordsOf } from "./engine/stored";
import type { Conversation } from "./engine/types";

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
  await app.press("role:tab[Data]");
  await app.press("label:Export");
  await app.waitFor("text:Not everything can be exported");
  const told = app.texts().find((text) => text.includes("not be read: Half"))!;
  expect(told.split("\n\n")).toEqual([
    "These chats could not be read: Half.", "1 chat was saved by another version of this app and cannot be shown.",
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
