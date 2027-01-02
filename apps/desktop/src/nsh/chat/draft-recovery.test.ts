import { signal } from "nsh";
import { expect, open, test } from "nsh/test";
import type { SimulationOptions } from "./draft-recovery";
import { createRecords, takenOf, type Unsent } from "./engine/drafts";
import { type ChatStorage, inTurns, memoryStorage } from "./engine/storage";
import { decode, encode, encodeMessage } from "./engine/stored";
import { append } from "./engine/tree";
import type { ChatState, Conversation, UserMessage } from "./engine/types";
import { createUnsent } from "./unsent";

test("a late replacement from a frozen window cannot erase a newer draft on recovery", async () => {
  for (const first of ["frozen", "current"]) {
    const disk = memoryStorage();
    const frozen = createRecords(disk, "frozen");
    const draft: Unsent = { id: "a", state: "draft", place: "chat", order: 1, text: "original", attachments: [] };
    await frozen.save(draft.id, draft);
    // Freezing releases the lock. Another window takes over and saves its own edit.
    const current = createRecords(disk, "current");
    await current.left("frozen");
    await current.save(draft.id, { ...draft, text: "edit" });
    // The late write lands, but removing the old revision fails.
    expect(await frozen.save("b", { ...draft, id: "b", text: "replacement", replaces: [takenOf(draft)] })).toBe(false);
    const next = createRecords(disk, "next");
    for (const item of (await next.left(first)).messages) await next.save(item.id, item);
    expect((await disk.heads()).map(({ data }) => decode<Unsent>(data).text).sort()).toEqual(["edit", "replacement"]);
  }
});

test("a replacement noted by an older version still removes what it took in", async () => {
  const disk = memoryStorage();
  const draft: Unsent = { id: "a", state: "draft", place: "chat", order: 1, text: "original", attachments: [] };
  await createRecords(disk, "closed").save(draft.id, draft);
  const data = encode({ ...draft, id: "b", text: "replacement", replaces: [takenOf(draft)], window: "closed" });
  await disk.write({ chat: "item-b", id: "item-b", revision: 1, data });
  const next = createRecords(disk, "next");
  const { messages } = await next.left("closed");
  expect(messages.map(({ text }) => text)).toEqual(["replacement"]);
  await next.save("b", messages[0]);
  expect((await disk.heads()).map(({ chat }) => chat)).toEqual(["item-b"]);
});

/** A device that cannot read pictures for now. */
const blind = (disk: ChatStorage) => {
  const now = { fails: true };
  return { now, device: { ...disk, readBlob: async (chat: string, id: string) => { if (now.fails) throw new Error("Busy"); return disk.readBlob(chat, id); } } };
};
const textsOn = async (disk: ChatStorage) => (await disk.heads()).map(({ data }) => decode<Unsent>(data).text).sort();
const withPicture: Unsent = { id: "a", state: "draft", place: "chat", order: 1, text: "same", attachments: [{ type: "image", id: "p", name: "p", dataUrl: "picture" }] };

test("all words are kept when the picture of the draft they were added to cannot be read", async () => {
  const disk = memoryStorage();
  await createRecords(disk, "closed").save("a", withPicture);
  const { now, device } = blind(disk);
  const records = createRecords(device, "open");
  const [left] = (await records.left("closed")).messages;
  if (!left) throw new Error("Nothing was left");
  // One took in the other, and then the same paragraph was typed once more.
  const second: Unsent = { ...left, id: "b", text: "same\n\nmiddle", replaces: [takenOf(left)] };
  const third: Unsent = { ...second, id: "c", text: "same\n\nmiddle\n\nsame", replaces: [takenOf(second), takenOf(left)] };
  await expect(records.save("b", second)).rejects.toThrow("Busy");
  await expect(records.save("c", third)).rejects.toThrow("Busy");
  expect(await textsOn(disk)).toEqual(["same", "same\n\nmiddle", third.text]);
  // The window is cut off here. The next one offers it once, with the picture.
  now.fails = false;
  const next = createRecords(disk, "next");
  const { messages } = await next.left("open");
  expect([messages.map(({ text }) => text), (await next.left("closed")).messages]).toEqual([[third.text], []]);
  await next.save("c", messages[0]);
  expect([await textsOn(disk), await disk.readBlob("item-c", "p")]).toEqual([[third.text], "picture"]);
});

test("a draft written anew under the id of a replaced one is not removed with the note of that one", async () => {
  for (const noted of ["by a closed window", "here"]) {
    const disk = memoryStorage();
    const old: Unsent = { ...withPicture, attachments: [] };
    const closed = createRecords(disk, "closed");
    await closed.save("a", old);
    const replacement: Unsent = { ...old, id: "b", text: "replacement", replaces: [takenOf(old)] };
    await closed.save("b", replacement);
    const records = noted === "here" ? closed : createRecords(disk, "open");
    const mine = noted === "here" ? replacement : (await records.left("closed")).messages[0];
    // Its revision begins with the time.
    await new Promise((resolve) => setTimeout(resolve, 2));
    await createRecords(disk, "late").save("a", { ...old, text: "newer" });
    await records.left("late");
    expect(await records.save("b", mine)).toBe(true);
    expect([noted, await textsOn(disk)]).toEqual([noted, ["newer", "replacement"]]);
  }
});

test("newer words that are recovered while the draft that took in the old ones is written are not removed with those", async () => {
  const disk = memoryStorage();
  const old: Unsent = { ...withPicture, attachments: [] };
  const resumed = createRecords(disk, "resumed");
  await resumed.save("a", old);
  let [reached, go] = [() => {}, () => {}];
  const writing = new Promise<void>((resolve) => { reached = resolve; });
  const finished = new Promise<void>((resolve) => { go = resolve; });
  const records = createRecords({ ...disk, write: async (record) => { if (record.id === "item-b") { reached(); await finished; } await disk.write(record); } }, "open");
  await records.left("resumed");
  const saved = records.save("b", { ...old, id: "b", text: "replacement", replaces: [takenOf(old)] });
  await writing;
  await resumed.save("a", { ...old, text: "newer" });
  const [newer] = (await records.left("resumed")).messages;
  go();
  expect([await saved, newer?.text, await textsOn(disk)]).toEqual([true, "newer", ["newer", "replacement"]]);
  // This window goes on with them.
  await records.save("a", { ...old, text: "newer still" });
  expect(await textsOn(disk)).toEqual(["newer still", "replacement"]);
});

/** A page whose lock can be lost, with a chat that is known and another one that is empty. */
function pageOn(disk: ChatStorage, service = memoryStorage(), ready: Promise<unknown> = Promise.resolve()) {
  const chat = (id: string, texts: readonly string[] = []): Conversation => texts.reduce((all, text) => append(all, { role: "user", id: `${id}-${text}`, parentId: null, createdAt: 0, parts: [{ type: "text", text }] }), { id, title: "", createdAt: 0, updatedAt: 0, messages: [], chosen: {} } as Conversation);
  const state = signal<ChatState>({
    conversations: [chat("known", ["before"]), chat("asked"), chat("fresh")], projects: [], selectedId: "fresh", reconnecting: [], channel: { state: "verified" }, history: { state: "ready", unreadable: 0 }, settings: { instructions: "" },
  });
  const sent: string[] = [];
  const lifetime = new AbortController();
  const now = { page: "first" };
  const unsent = createUnsent({
    engine: {
      state, edit: () => true, stop: () => {}, reconnect: () => {},
      // The service has it at once, but no receipt comes.
      send: ({ id = "", text }, _model, to = "") => {
        sent.push(text);
        const message: UserMessage = { role: "user", id, parentId: null, createdAt: 0, parts: [{ type: "text", text }] };
        void service.write({ chat: to, id, revision: 1, data: encodeMessage(message) });
        state.update((all) => ({ ...all, conversations: all.conversations.map((one) => one.id === to ? append(one, message) : one) }));
        return true;
      },
    },
    state, open: () => true, modelFor: () => "m", takes: () => true, onLeft: () => {}, onHeld: () => {}, storage: service, loaded: Promise.resolve(),
    device: ready.then(() => ({ ...disk, alone: disk.alone ?? inTurns(), holder: async () => now.page })), signal: lifetime.signal,
  });
  const select = (selectedId: string) => state.update((all) => ({ ...all, selectedId }));
  const without = (id: string) => state.update((all) => ({ ...all, conversations: all.conversations.filter((one) => one.id !== id) }));
  const back = (id: string) => state.update((all) => ({ ...all, conversations: [...all.conversations, chat(id, ["before"])] }));
  const loseLock = () => { now.page += " again"; return unsent.back(); };
  return { ...unsent, sent, select, without, bringBack: back, loseLock, queued: () => unsent.queue().map(({ text }) => text), end: () => lifetime.abort() };
}

test("words kept without their picture are there once after the lock was lost", async () => {
  const disk = { ...memoryStorage(), alone: inTurns() };
  await createRecords(disk, "closed").save("a", { ...withPicture, place: "new", text: "old" });
  const { now, device } = blind(disk);
  let open = () => {};
  const page = pageOn(device, undefined, new Promise<void>((resolve) => { open = resolve; }));
  page.writeDraft((draft) => ({ ...draft, text: "typed" }));
  open();
  await page.flush();
  expect([page.draft().text, await textsOn(disk)]).toEqual(["old\n\ntyped", ["old", "old\n\ntyped"]]);
  await page.loseLock();
  now.fails = false;
  await page.flush();
  await page.flush();
  expect([page.draft().text, page.queued(), await textsOn(disk)]).toEqual(["old\n\ntyped", [], ["old\n\ntyped"]]);
  page.end();
});

test("a first Ask question that was not noted when the lock was lost shows on the new chat page", async () => {
  const disk = memoryStorage();
  const page = pageOn(disk);
  await page.flush();
  // The tab was frozen, and its lock was freed. It finds out while the question waits to be noted.
  const back = page.loseLock();
  expect(page.sendTo("asked", "question", "m")).toBe(true);
  await back;
  expect([page.queued(), page.sent]).toEqual([["question"], []]);
  await page.flush();
  expect(await textsOn(disk)).toEqual(["question"]);
  page.end();
});

test("a question for a chat that is missing for now does not show on the new chat page when the lock is lost", async () => {
  const page = pageOn(memoryStorage());
  await page.flush();
  page.select("known");
  const back = page.loseLock();
  expect(page.sendTo("known", "question", "m")).toBe(true);
  page.without("known");
  page.select("fresh");
  await back;
  expect(page.queued()).toEqual([]);
  page.bringBack("known");
  page.select("known");
  expect([page.queued(), page.sent]).toEqual([["question"], []]);
  page.end();
});

test("a question that went out before the lock was lost is not sent again by hand, nor shown in another chat", async () => {
  for (const isMissing of [false, true]) {
    const disk = memoryStorage();
    const page = pageOn({ ...disk, write: async () => { throw new Error("Full"); } });
    await page.flush();
    expect(page.sendTo("asked", "question", "m")).toBe(true);
    for (let tries = 0; tries < 50 && !page.sent.length; tries++) await new Promise((resolve) => setTimeout(resolve));
    expect(page.sent).toEqual(["question"]);
    if (isMissing) page.without("asked");
    await page.loseLock();
    expect([isMissing, page.queued()]).toEqual([isMissing, []]);
    if (isMissing) page.bringBack("asked");
    page.select("asked");
    page.sendQueued();
    for (let tries = 0; tries < 20; tries++) await new Promise((resolve) => setTimeout(resolve));
    expect([isMissing, page.sent, page.queued()]).toEqual([isMissing, ["question"], []]);
    page.end();
  }
});

async function simulate(options: SimulationOptions) {
  const app = await open("./draft-recovery.ts", { clock: { time: 1_700_000_000_000 }, storage: { options: JSON.stringify(options) } });
  if (options.stall) await app.clock?.runFor(32_000);
  await app.waitUntil(() => Boolean(app.storage().result), { timeout: 120_000 });
  expect(JSON.parse(app.storage().result ?? "")).toEqual({ failed: 0, kinds: { noPicture: 0, undead: 0, bare: 0, unnoted: 0, untold: 0, lost: 0, sentTwice: 0, unwanted: 0, back: 0, shownTwice: 0, oneId: 0, stranded: 0, twoOwners: 0 }, first: [] });
}

test("one stalled draft write shows a late notice after 30 seconds and clears it on success", () =>
  simulate({ windows: 1, faults: false, steps: 0, stall: true }), 120_000);

test("a refused draft reaches the other window even if an older read finishes after the handoff fails", () =>
  simulate({ windows: 2, steps: 0, retry: true }), 120_000);

for (const [name, options] of [
  ["one window", { windows: 1, faults: false }],
  ["one window on a device that fails", { windows: 1 }],
  ["two windows", { windows: 2 }],
  ["three windows on a healthy device", { faults: false }],
  ["three windows on a device that fails", {}],
  ["three windows that are frozen and come back", { faults: false, freezes: true }],
  ["a device that does not answer, and two windows", { windows: 2, hangs: true }],
] as const) {
  test(`random writing, sending and closing loses nothing and sends nothing twice: ${name}`, () => simulate(options), 120_000);
}
