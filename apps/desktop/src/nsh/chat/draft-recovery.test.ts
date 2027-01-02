import { signal } from "nsh";
import { expect, open, test } from "nsh/test";
import type { SimulationOptions } from "./draft-recovery";
import { createRecords, takenOf, type Unsent } from "./engine/drafts";
import { inTurns, memoryStorage } from "./engine/storage";
import { decode, encode } from "./engine/stored";
import type { ChatState, Conversation } from "./engine/types";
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
  expect((await createRecords(disk, "next").left("closed")).messages.map(({ text }) => text)).toEqual(["replacement"]);
  expect((await disk.heads()).map(({ chat }) => chat)).toEqual(["item-b"]);
});

test("words are kept when the picture of the draft they were added to cannot be read", async () => {
  const disk = memoryStorage();
  const old: Unsent = { id: "a", state: "draft", place: "chat", order: 1, text: "old", attachments: [{ type: "image", id: "p", name: "p", dataUrl: "picture" }] };
  await createRecords(disk, "closed").save(old.id, old);
  let fails = true;
  const records = createRecords({ ...disk, readBlob: async (chat, id) => { if (fails) throw new Error("Busy"); return disk.readBlob(chat, id); } }, "open");
  const [left] = (await records.left("closed")).messages;
  if (!left) throw new Error("Nothing was left");
  const joined: Unsent = { ...left, id: "b", text: "old\n\nnew", replaces: [takenOf(left)] };
  const texts = async () => (await disk.heads()).map(({ data }) => decode<Unsent>(data).text).sort();
  await expect(records.save(joined.id, joined)).rejects.toThrow("Busy");
  expect(await texts()).toEqual(["new", "old"]);
  fails = false;
  expect(await records.save(joined.id, joined)).toBe(true);
  expect(await texts()).toEqual(["old\n\nnew"]);
  expect(await disk.readBlob("item-b", "p")).toBe("picture");
});

test("a first Ask question that was not noted when the lock was lost shows on the new chat page", async () => {
  const chat = (id: string): Conversation => ({ id, title: "", createdAt: 0, updatedAt: 0, messages: [], chosen: {} });
  const state = signal<ChatState>({
    conversations: [chat("asked"), chat("fresh")], projects: [], selectedId: "fresh", reconnecting: [], channel: { state: "verified" }, history: { state: "ready", unreadable: 0 }, settings: { instructions: "" },
  });
  const sent: string[] = [];
  const disk = memoryStorage();
  const lifetime = new AbortController();
  let page = "first";
  const unsent = createUnsent({
    engine: { state, send: ({ text }) => { sent.push(text); return true; }, edit: () => true, stop: () => {}, reconnect: () => {} },
    state, open: () => true, modelFor: () => "m", takes: () => true, onLeft: () => {}, onHeld: () => {}, storage: memoryStorage(), loaded: Promise.resolve(),
    device: Promise.resolve({ ...disk, alone: inTurns(), holder: async () => page }), signal: lifetime.signal,
  });
  await unsent.flush();
  // The tab was frozen, and its lock was freed. It finds out while the question waits to be noted.
  page = "second";
  const back = unsent.back();
  expect(unsent.sendTo("asked", "question", "m")).toBe(true);
  await back;
  expect([unsent.queue().map(({ text }) => text), sent]).toEqual([["question"], []]);
  await unsent.flush();
  expect((await disk.heads()).map(({ data }) => decode<Unsent>(data).text)).toEqual(["question"]);
  lifetime.abort();
});

async function simulate(options: SimulationOptions) {
  const app = await open("./draft-recovery.ts", { clock: { time: 1_700_000_000_000 }, storage: { options: JSON.stringify(options) } });
  await app.waitUntil(() => Boolean(app.storage().result), { timeout: 120_000 });
  expect(JSON.parse(app.storage().result ?? "")).toEqual({ failed: 0, kinds: { noPicture: 0, undead: 0, bare: 0, unnoted: 0, untold: 0, lost: 0, sentTwice: 0, unwanted: 0, back: 0, shownTwice: 0, oneId: 0, stranded: 0, twoOwners: 0 }, first: [] });
}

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
