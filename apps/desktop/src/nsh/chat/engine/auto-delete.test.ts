import { expect, test } from "nsh/test";
import { deleteDate } from "./auto-delete";
import { createChatEngine } from "./engine";
import { type ChatStorage, memoryValues, plainStorage } from "./storage";
import { recordsOf } from "./stored";
import { ChatError, type ChannelProof, CHANNEL_CHECKS, type ChatTransport, type Turn } from "./types";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 100 * DAY + DAY / 2;
const proof: ChannelProof = { at: 0, checks: CHANNEL_CHECKS.map((id) => ({ id, passed: true })), facts: [], evidence: {} };

/** A chat last written in 90 days ago, one yesterday, and the apps that read them. */
async function saved() {
  let time = NOW;
  const values = memoryValues();
  const storage = plainStorage(values, "", () => time);
  for (const [id, updatedAt] of [["old", 10 * DAY], ["new", 99 * DAY]] as const) {
    for (const record of recordsOf({
      id, title: id, createdAt: 1, updatedAt, chosen: {},
      messages: [{ role: "user", id: `${id}-message`, parentId: null, createdAt: 1, parts: [{ type: "text", text: id }] }],
    })) await storage.write(record);
  }
  const start = async (client: ChatStorage = storage) => {
    const turns: Turn[] = [];
    const transport: ChatTransport = {
      verify: async (_signal, report) => report(proof), listModels: async () => [], features: async () => ({}), transcribe: async () => ({ text: "" }), check: async () => ({ state: "verified" }),
      start: async (turn) => {
        turns.push(turn);
        const { chat, records, deleteAt } = turn.store!;
        for (const record of records) await storage.write(record);
        await storage.setDeleteDates([{ chat, deleteAt: deleteAt! }]);
        return { startedAt: time, created: true };
      },
      follow: () => { throw new ChatError("notFound", "None."); }, cancel: async () => {},
    };
    const engine = createChatEngine({ transport, storage: client, account: "account", device: memoryValues(), onChange: () => {}, now: () => time });
    await engine.load();
    await engine.verify();
    await engine.saved();
    return { engine, turns, dates: () => Object.fromEntries(engine.state().conversations.filter(({ title }) => title).map(({ id, deleteAt }) => [id, deleteAt])) };
  };
  return { storage, start, pass: (ms: number) => { time += ms; } };
}

test("the date is the last message's and so many days, a day ahead at least, at midnight UTC", () => {
  expect(deleteDate({ updatedAt: 99 * DAY + 1 }, 7, NOW)).toBe(107 * DAY);
  expect(deleteDate({ updatedAt: 1 }, 7, NOW)).toBe(102 * DAY);
  expect(deleteDate({ updatedAt: 1 }, undefined, NOW)).toBe(null);
});

test("old chats go when it was said, however often the app is opened, and others stay", async () => {
  const { start, pass } = await saved();
  const { engine, dates } = await start();
  await engine.setAutoDelete(30);
  expect(dates()).toEqual({ old: 102 * DAY, new: 129 * DAY });
  pass(DAY);
  expect((await start()).dates()).toEqual({ old: 102 * DAY, new: 129 * DAY });
  pass(DAY / 2);
  expect((await start()).dates()).toEqual({ new: 129 * DAY });
});

test("each message carries the date, or that there is none", async () => {
  const { start } = await saved();
  const { engine, turns, dates } = await start();
  const send = async () => {
    engine.create();
    engine.send({ text: "hi" }, "m");
    await engine.saved();
    return turns.at(-1)!.store!.deleteAt;
  };
  expect(await send()).toBe(null);
  await engine.setAutoDelete(7);
  expect(await send()).toBe(108 * DAY);
  await engine.setAutoDelete(undefined);
  expect(await send()).toBe(null);
  expect(new Set(Object.values(dates()))).toEqual(new Set([undefined]));
});

test("a chat written by a device that did not know the setting gets its date, and the setting survives that device's own change", async () => {
  const { storage, start } = await saved();
  const behind = await start();
  await (await start()).engine.setAutoDelete(30);
  behind.engine.setInstructions("Short.");
  await behind.engine.saved();
  await storage.setDeleteDates([{ chat: "new", deleteAt: null }]);
  const { engine, dates } = await start();
  expect(engine.state().settings).toEqual({ instructions: "Short.", autoDeleteDays: 30 });
  expect(dates()).toEqual({ old: 102 * DAY, new: 129 * DAY });
});

test("without the dates there is no setting", async () => {
  const { storage, start } = await saved();
  const { engine } = await start({ ...storage, setDeleteDates: async () => { throw new ChatError("network", "Offline."); } });
  await expect(engine.setAutoDelete(30)).rejects.toThrow("Offline.");
  expect(engine.state().settings.autoDeleteDays).toBe(undefined);
  expect((await start()).engine.state().settings.autoDeleteDays).toBe(undefined);
});
