// Nothing that was read in part counts as whole: docs/client-architecture.md, "Whole or not at all".
import { expect, test } from "nsh/test";
import { createChatEngine } from "./engine";
import { idleService } from "./fake-service";
import { type ChatStorage, type HeadChange, memoryStorage, memoryValues } from "./storage";
import { decodeMessage, encode, recordsOf } from "./stored";
import { textOf } from "./tree";
import { ChatError, type Conversation, type Message, type MessagePart } from "./types";

const user = (id: string, parentId: string | null, ...parts: MessagePart[]): Message => ({ role: "user", id, parentId, createdAt: Number(id.slice(1)), parts: [...parts, { type: "text", text: `Text ${id}` }] });
const chat = (id: string, messages: Message[]): Conversation => ({ id, title: id.toUpperCase(), createdAt: 1, updatedAt: 1, chosen: {}, messages });
const newer = JSON.stringify({ version: 2, value: { anything: true } });
const pause = () => new Promise((resolve) => setTimeout(resolve, 10));

/** An engine on a storage that tells it of a change whenever the test does. */
async function open(storage: ChatStorage, chats: Conversation[]) {
  for (const one of chats) for (const record of recordsOf(one)) await storage.write(record);
  const news: HeadChange[][] = [];
  let wake = () => {};
  const engine = createChatEngine({
    transport: idleService(), account: "account", device: memoryValues(), onChange: () => {}, retryDelay: () => 5,
    storage: { ...storage, async changes() { while (!news.length) await new Promise<void>((resolve) => { wake = resolve; }); return { changes: news.shift()!, heard: true }; } },
  });
  await Promise.all([engine.verify(), engine.load()]);
  return {
    engine, now: (id: string) => engine.state().conversations.find((one) => one.id === id)!,
    tell: async (...ids: string[]) => { const heads = await storage.heads(); news.push(ids.map((id) => ({ chat: id, head: heads.find(({ chat }) => chat === id) }))); wake(); await pause(); },
  };
}

test("what is done to all chats leaves alone what this version cannot tell from a project or a computer, and says that something is left", async () => {
  for (const task of ["removeAll", "binAll", "emptyBin"] as const) {
    const storage = memoryStorage();
    await storage.write({ chat: "later", id: "later", revision: 1, data: JSON.stringify({ version: 2, value: { kind: "project", name: "Sea" } }) });
    await storage.write({ chat: "kind", id: "kind", revision: 1, data: encode({ kind: "later" }) });
    const { engine } = await open(storage, [chat("a", [user("m1", null)])]);
    if (task === "emptyBin") for (const id of ["a", "later", "kind"]) await storage.bin(id);
    const again = task === "emptyBin" ? await open(storage, []) : undefined;
    const done = await (again?.engine ?? engine)[task]();
    const left = (await storage.heads()).filter(({ binnedUntil }) => task !== "binAll" || !binnedUntil).map(({ chat }) => chat).sort();
    expect([task, done, left]).toEqual([task, "unknown", ["kind", "later"]]);
    engine.dispose();
    again?.engine.dispose();
  }
});
