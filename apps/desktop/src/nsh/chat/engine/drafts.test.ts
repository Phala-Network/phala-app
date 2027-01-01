import { expect, test } from "nsh/test";
import { createRecords, type Unsent, withoutTaken } from "./drafts";
import { sealedStorage } from "./sealed";
import { type ChatStorage, inTurns, type KeyValues, memoryStorage, memoryValues, plainStorage } from "./storage";
import { decode, encode } from "./stored";
import type { ImagePart } from "./types";

const key = () => crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
const image = (id: string): ImagePart => ({ type: "image", id, name: `${id}.png`, dataUrl: `data:image/png;base64,${id}` });
const draft = (text: string, more: Partial<Unsent> = {}): Unsent => ({ id: "one", state: "draft", place: "chat", window: "a", order: 1, text, attachments: [], ...more });
const waiting = (id: string, text = id, more: Partial<Unsent> = {}): Unsent => ({ id, state: "waiting", place: "chat", order: 1, text, attachments: [], model: "m", ...more });
const all = async (values: KeyValues) => (await Promise.all((await values.keys()).map(async (name) => `${name} ${await values.getItem(name)}`))).join("\n");
const textsOf = (messages: readonly Unsent[]) => messages.map(({ state, text, attachments }) => [state, text, ...attachments.map((part) => part.type === "image" && part.dataUrl)].join(" "));

/** One place as 20f7b3c1 and 4cef50a2 saved it. */
async function before(disk: ChatStorage) {
  const bare = { ...image("pic"), dataUrl: "" };
  await disk.writeBlob("chat", "pic", image("pic").dataUrl);
  await disk.write({ chat: "chat", id: "chat", revision: 4, data: encode({
    text: "draft", attachments: [bare], research: true, sending: [{ id: "edit", edits: "original", chat: "chat", text: "changed", attachments: [] }],
    queue: [{ id: "next", text: "queued", attachments: [bare], model: "m" }, { id: "last", text: "after it", attachments: [], model: "" }],
  }) });
}
const converted = ["draft draft data:image/png;base64,pic", "sending changed", "waiting after it", "waiting queued data:image/png;base64,pic"];

test("a draft with its pictures survives closing the app, and nothing of it is readable on the device", async () => {
  const values = memoryValues();
  const secret = await key();
  const start = () => createRecords(sealedStorage(plainStorage(values), secret), "a");
  const message = draft("secret plan", { attachments: [image("one"), image("two")] });
  await start().save("one", message, false);
  const raw = await all(values);
  for (const word of ["secret", "one.png", "base64"]) expect(raw.includes(word)).toBe(false);
  expect((await start().load()).messages).toEqual([message]);
});

test("a picture that was taken off, and a draft that was emptied, leave nothing behind", async () => {
  const values = memoryValues();
  const records = createRecords(plainStorage(values), "a");
  await records.save("one", draft("a", { attachments: [image("one"), image("two")] }), false);
  await records.save("one", draft("a", { attachments: [image("two")] }), false);
  expect((await values.keys()).sort()).toEqual(["item-one/image/two", "item-one/item-one"]);
  await records.save("one", draft(" "), false);
  expect(await values.keys()).toEqual([]);
});

test("sealed data cannot stand in for another record or an older revision", async () => {
  const values = memoryValues();
  const storage = sealedStorage(plainStorage(values), await key());
  await storage.write({ chat: "a", id: "a", revision: 1, data: "one" });
  await storage.write({ chat: "b", id: "b", revision: 1, data: "two" });
  const [first, second] = [await values.getItem("a/a"), await values.getItem("b/b")];
  await values.setItem("a/a", second!);
  await values.setItem("b/b", first!.replace("1 ", "2 "));
  expect(await storage.heads()).toEqual([]);
});

test("what an earlier version kept comes back whole, sealed as it was, and is turned over once", async () => {
  const values = memoryValues();
  const storage = sealedStorage(plainStorage(values), await key());
  await before(storage);
  const { messages } = await createRecords(storage, "a").load();
  expect(textsOf(messages).sort()).toEqual(converted);
  expect([messages.find(({ edits }) => edits)?.edits, messages.find(({ state }) => state === "draft")?.research, messages.filter(({ state }) => state === "waiting").map(({ id }) => id)]).toEqual(["original", true, ["next", "last"]]);
  expect((await values.keys()).filter((name) => name.startsWith("chat/"))).toEqual([]);
  expect((await createRecords(storage, "b").load()).messages).toEqual(messages);
});

test("the turning over of old records, cut after each single write, goes on when two windows start at once", async () => {
  let cuts = 0;
  for (let at = 0; ; at++) {
    const disk = { ...memoryStorage(), alone: inTurns() };
    await before(disk);
    let left = at;
    const step = <T extends unknown[], R>(work: (...given: T) => Promise<R>) => async (...given: T): Promise<R> => {
      if (left-- <= 0) throw new Error("Closed");
      return work(...given);
    };
    const first = createRecords({ ...disk, alone: inTurns(), write: step(disk.write), writeBlob: step(disk.writeBlob), remove: step(disk.remove) }, "a");
    // What is half turned over is not shown, so nobody can send or change it twice.
    const { messages, whole } = await first.load();
    expect(whole ? textsOf(messages).sort() : textsOf(messages)).toEqual(whole ? converted : []);
    const windows = await Promise.all(["b", "c"].map((window) => createRecords(disk, window).load()));
    for (const window of windows) expect([window.whole, textsOf(window.messages).sort()]).toEqual([true, converted]);
    expect((await disk.heads()).every(({ chat }) => chat.startsWith("item-"))).toBe(true);
    if (whole) break;
    cuts += 1;
  }
  // Two pictures, four messages, and the old record.
  expect(cuts).toBe(7);
});

test("what a tab of the version before writes later is turned over too, and replaces nothing", async () => {
  const disk = memoryStorage();
  await before(disk);
  await createRecords(disk, "a").load();
  // It still has the queue, and its revisions begin anew.
  await disk.write({ chat: "chat", id: "chat", revision: 4, data: encode({ text: "draft 2", attachments: [], sending: [], queue: [{ id: "next", text: "queued 2", attachments: [], model: "m" }, { id: "last", text: "after it", attachments: [], model: "" }] }) });
  const { messages } = await createRecords(disk, "a").load();
  expect(textsOf(messages).sort()).toEqual(["draft draft 2", converted[0], converted[1], converted[2], "waiting queued 2", converted[3]].sort());
  expect(messages.find(({ text }) => text === "queued 2")?.held).toBe(true);
});

test("what a tab of the version before writes during the turning over is not removed with what was read", async () => {
  const disk = memoryStorage();
  await before(disk);
  let writes = 0;
  const write = async (record: Parameters<ChatStorage["write"]>[0]) => {
    if (!writes++) await disk.write({ chat: "chat", id: "chat", revision: 5, data: encode({ text: "draft and more", attachments: [], sending: [], queue: [] }) });
    await disk.write(record);
  };
  const { messages, whole } = await createRecords({ ...disk, write }, "a").load();
  expect([whole, textsOf(messages).includes("draft draft and more"), (await disk.heads()).every(({ chat }) => chat.startsWith("item-"))]).toEqual([true, true, true]);
});

test("words that were taken in and had arrived are taken out wherever they stand, and changed ones stay", () => {
  const left = (text: string) => withoutTaken({ text, attachments: [] }, { id: "x", text: "sent", files: [] }).text;
  expect(["sent", "sent\n\nb", "a\n\nsent", "a\n\nsent\n\nb", "sent too\n\nb", "a sent"].map(left)).toEqual(["", "b", "a", "a\n\nb", "sent too\n\nb", "a sent"]);
});

test("a picture that two messages have stays with the one that is left", async () => {
  const disk = memoryStorage();
  const other = createRecords(disk, "a");
  for (const id of ["x", "y"]) await other.save(id, waiting(id, id, { attachments: [image("pic")] }), false);
  // The other window sends one while this one is opening.
  const storage: ChatStorage = { ...disk, readBlob: async (chat, id) => { await other.save("y", undefined, true); return disk.readBlob(chat, id); } };
  const { messages } = await createRecords(storage, "b").load();
  expect(textsOf(messages.filter(({ id }) => id === "x"))).toEqual(["waiting x data:image/png;base64,pic"]);
});

test("a message that another window sent is not offered again because its picture went with it", async () => {
  const disk = memoryStorage();
  const other = createRecords(disk, "a");
  await other.save("x", waiting("x", "x", { attachments: [image("pic")] }), false);
  let fails = true;
  const here = createRecords({ ...disk, readBlob: async (chat, id) => { if (fails) throw new Error("Busy"); return disk.readBlob(chat, id); } }, "b");
  const [message] = (await here.load()).messages;
  here.take(message!);
  fails = false;
  await other.save("x", undefined, true);
  const sending = { ...await here.fill(message!), state: "sending" as const };
  expect([await here.save("x", sending, true), (await disk.heads()).length]).toEqual([{ now: undefined, fork: undefined }, 0]);
});

test("one failed read of a picture loses neither it nor the words", async () => {
  const disk = memoryStorage();
  await before(disk);
  let fails = true;
  const storage: ChatStorage = { ...disk, readBlob: async (chat, id) => { if (fails) throw new Error("Busy"); return disk.readBlob(chat, id); } };
  expect((await createRecords(storage, "a").load()).whole).toBe(false);
  expect((await disk.heads()).some(({ chat }) => chat === "chat")).toBe(true);
  fails = false;
  expect(textsOf((await createRecords(storage, "a").load()).messages).sort()).toEqual(converted);
  // Once more, when it is a record of its own. The words are there, and the picture is as soon as it can be read.
  fails = true;
  const records = createRecords(storage, "b");
  const message = (await records.load()).messages.find(({ id }) => id === "next")!;
  expect(textsOf([message])).toEqual(["waiting queued "]);
  expect(await records.fill(message).then(() => "filled", () => "failed")).toBe("failed");
  fails = false;
  expect(textsOf([await records.fill(message)])).toEqual(["waiting queued data:image/png;base64,pic"]);
});

test("of two windows that change one waiting message, the second keeps its words as a message of its own", async () => {
  const disk = { ...memoryStorage(), alone: inTurns() };
  const [a, b] = [createRecords(disk, "a"), createRecords(disk, "b")];
  await a.save("q", waiting("q"), false);
  for (const records of [a, b]) records.take(waiting("q"));
  await a.save("q", waiting("q", "mine"), false);
  const found = await b.save("q", waiting("q", "theirs"), false);
  expect([found?.now?.text, found?.fork?.text, found?.fork?.held]).toEqual(["mine", "theirs", true]);
  // Nor is another wording removed by a window that has not seen it, or moved over.
  const c = createRecords(disk, "c");
  c.take(waiting("q"));
  expect((await c.save("q", undefined, false))?.now?.text).toBe("mine");
  c.take(waiting("q"));
  expect((await c.save("q", waiting("q", "q", { order: 9 }), false))?.now?.text).toBe("mine");
  expect(textsOf((await c.load()).messages).sort()).toEqual(["waiting mine", "waiting theirs"]);
});

test("words that were taken in are never beside those that took them, whichever write is the last", async () => {
  for (const cut of [0, 1, 2]) {
    const disk = memoryStorage();
    const first = createRecords(disk, "a");
    await first.save("old", waiting("old", "first"), false);
    let left = cut;
    const step = <T extends unknown[], R>(work: (...given: T) => Promise<R>) => async (...given: T): Promise<R> => { if (left-- <= 0) throw new Error("Closed"); return work(...given); };
    const cutOff = createRecords({ ...disk, write: step(disk.write), remove: step(disk.remove) }, "a");
    await cutOff.save("new", draft("first\n\nsecond", { id: "new", replaces: [{ id: "old", text: "first", files: [] }] }), false).catch(() => {});
    const { messages } = await createRecords(disk, "b").load();
    expect(textsOf(messages)).toEqual(cut ? ["draft first\n\nsecond"] : ["waiting first"]);
    // They go before it does, so they cannot come back then.
    const last = createRecords(disk, "b");
    for (const message of messages) last.take(message, message.state === "draft" || undefined);
    for (const { id } of messages) await last.save(id, undefined, true);
    expect(await disk.heads()).toEqual([]);
  }
});

test("a damaged record, and one of a newer version, stay as they are and keep no others from being read", async () => {
  const disk = memoryStorage();
  for (const [chat, data] of [["item-x", "damaged"], ["item-y", '{"version":2,"value":{}}'], ["new", "damaged"]] as const) await disk.write({ chat, id: chat, revision: 1, data });
  const records = createRecords(disk, "a");
  await records.save("one", draft("typed"), false);
  const { messages, whole } = await createRecords(disk, "b").load();
  expect([textsOf(messages), whole, (await disk.heads()).map(({ chat }) => chat).sort()]).toEqual([["draft typed"], true, ["item-one", "item-x", "item-y", "new"]]);
  expect(decode<Unsent>((await disk.record("item-one", "item-one"))!.data).text).toBe("typed");
});
