import { expect, test } from "nsh/test";
import { deleteDate } from "./auto-delete";
import { createChatEngine } from "./engine";
import { fakeService } from "./fake-service";
import { type ChatStorage, memoryValues, plainStorage } from "./storage";
import { recordsOf } from "./stored";
import { ChatError, type Turn } from "./types";
import { offered } from "./trial";

// Each of them still works for when it is offered again.
for (const way of Object.keys(offered) as (keyof typeof offered)[]) offered[way] = true;

const DAY = 24 * 60 * 60 * 1000;
const NOW = 100 * DAY + DAY / 2;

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
    const { transport } = fakeService({ chats: storage, answer: (turn) => { turns.push(turn); return {}; } });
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

test("a device whose copy still has the setting that was switched off elsewhere gives no chat a date", async () => {
  const { storage, start } = await saved();
  const { engine } = await start();
  await engine.setAutoDelete(30);
  const before = (await storage.heads()).map((head) => ({ ...head, deleteAt: undefined }));
  await engine.setAutoDelete(undefined);
  let set = 0;
  let synced = false;
  const later = await start({ ...storage, heads: async (here) => here && !synced ? before : storage.heads(), sync: async () => { synced = true; }, setDeleteDates: (dates) => { set += dates.length; return storage.setDeleteDates(dates); } });
  await later.engine.saved();
  expect([set, (await storage.heads()).some(({ deleteAt }) => deleteAt)]).toEqual([0, false]);
});

test("no date is set from an old copy, however often the list cannot be asked for, and what is due is set after the first answer", async () => {
  for (const days of [undefined, 30]) {
    const { storage, start } = await saved();
    const { engine } = await start();
    await engine.setAutoDelete(days ? undefined : 30);
    const before = (await storage.heads()).map((head) => ({ ...head, deleteAt: undefined }));
    await engine.setAutoDelete(days);
    if (days) await storage.setDeleteDates(["old", "new"].map((chat) => ({ chat, deleteAt: null })));
    let answered = false;
    const sets: boolean[] = [];
    const { engine: later } = await start({
      ...storage, heads: async () => answered ? storage.heads() : before,
      sync: async () => { if (!answered) throw new ChatError("network", "Offline."); },
      setDeleteDates: (dates) => { sets.push(answered); return storage.setDeleteDates(dates); },
      changes: async () => {
        if (answered) return new Promise(() => {});
        await new Promise((resolve) => setTimeout(resolve, 20));
        answered = true;
        return { changes: (await storage.heads()).map((head) => ({ chat: head.chat, head })), heard: true };
      },
    });
    for (let tries = 0; !answered || (days && !sets.length && tries < 100); tries++) await new Promise((resolve) => setTimeout(resolve, 5));
    await later.saved();
    expect(sets).toEqual(days ? [true] : []);
    later.dispose();
  }
});

test("the setting is stored with the dates also where this device had it already and another one switched it off", async () => {
  const { start } = await saved();
  await (await start()).engine.setAutoDelete(30);
  const here = await start();
  await (await start()).engine.setAutoDelete(undefined);
  await here.engine.setAutoDelete(30);
  const { engine, dates } = await start();
  expect([engine.state().settings.autoDeleteDays, dates()]).toEqual([30, { old: 102 * DAY, new: 129 * DAY }]);
});

test("without the dates there is no setting", async () => {
  const { storage, start } = await saved();
  const { engine } = await start({ ...storage, setDeleteDates: async () => { throw new ChatError("network", "Offline."); } });
  await expect(engine.setAutoDelete(30)).rejects.toThrow("Offline.");
  expect(engine.state().settings.autoDeleteDays).toBe(undefined);
  expect((await start()).engine.state().settings.autoDeleteDays).toBe(undefined);
});
