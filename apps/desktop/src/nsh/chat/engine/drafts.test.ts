import { expect, test } from "nsh/test";
import { createRecords, type Unsent, withoutTaken } from "./drafts";
import { sealedStorage } from "./sealed";
import { type ChatStorage, inTurns, type KeyValues, memoryStorage, memoryValues, plainStorage } from "./storage";
import { decode, encode } from "./stored";
import type { ImagePart } from "./types";

const key = () => crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
const image = (id: string): ImagePart => ({ type: "image", id, name: `${id}.png`, dataUrl: `data:image/png;base64,${id}` });
const draft = (text: string, more: Partial<Unsent> = {}): Unsent => ({ id: "one", state: "draft", place: "chat", order: 1, text, attachments: [], ...more });
const waiting = (id: string, text = id, more: Partial<Unsent> = {}): Unsent => ({ id, state: "waiting", place: "chat", order: 1, text, attachments: [], model: "m", ...more });
const all = async (values: KeyValues) => (await Promise.all((await values.keys()).map(async (name) => `${name} ${await values.getItem(name)}`))).join("\n");
const textsOf = (messages: readonly Unsent[]) => messages.map(({ state, text, attachments }) => [state, text, ...attachments.map((part) => part.type === "image" && part.dataUrl)].join(" "));

/** A window that opens while no other one does, and goes on with all that is there, or only with what `from` left. */
async function opened(storage: ChatStorage, window: string, from?: string) {
  const records = createRecords(storage, window);
  const left = [];
  for (const other of from ? [from] : await records.windows()) left.push(await records.left(other));
  return { records, messages: left.flatMap(({ messages }) => messages).sort((a, b) => a.order - b.order), whole: left.every(({ whole }) => whole) };
}
/** The same, and has written all of it as its own. */
async function owner(storage: ChatStorage, window: string) {
  const all = await opened(storage, window);
  for (const message of all.messages) await all.records.save(message.id, message);
  return all;
}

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
  await start().save("one", message);
  const raw = await all(values);
  for (const word of ["secret", "one.png", "base64"]) expect(raw.includes(word)).toBe(false);
  expect((await opened(sealedStorage(plainStorage(values), secret), "b")).messages).toEqual([{ ...message, window: "a" }]);
});

test("a picture that was taken off, and a draft that was emptied, leave nothing behind", async () => {
  const values = memoryValues();
  const records = createRecords(plainStorage(values), "a");
  await records.save("one", draft("a", { attachments: [image("one"), image("two")] }));
  await records.save("one", draft("a", { attachments: [image("two")] }));
  expect((await values.keys()).sort()).toEqual(["item-one/image/two", "item-one/item-one"]);
  await records.save("one", draft(" "));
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
  const { messages } = await owner(storage, "a");
  expect(textsOf(messages).sort()).toEqual(converted);
  expect([messages.find(({ edits }) => edits)?.edits, messages.find(({ state }) => state === "draft")?.research, messages.filter(({ state }) => state === "waiting").map(({ id }) => id)]).toEqual(["original", true, ["next", "last"]]);
  expect((await values.keys()).filter((name) => name.startsWith("chat/"))).toEqual([]);
  expect((await opened(storage, "b")).messages).toEqual(messages.map((message) => ({ ...message, window: "a" })));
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
    const first = { ...disk, alone: inTurns(), write: step(disk.write), writeBlob: step(disk.writeBlob), remove: step(disk.remove) };
    // What is half turned over is not shown, so nobody can send or change it twice.
    const { messages, whole } = await opened(first, "a");
    expect(whole ? textsOf(messages).sort() : textsOf(messages)).toEqual(whole ? converted : []);
    const windows = await Promise.all(["b", "c"].map((window) => opened(disk, window, "old")));
    for (const window of windows) expect([window.whole, textsOf(window.messages).sort()]).toEqual([true, converted]);
    // Both wrote at once, which the lock prevents. Even so each message has one of them as its owner.
    const wins = await Promise.all(windows.map(({ records, messages }) => Promise.all(messages.map((message) => records.save(message.id, message)))));
    expect(wins[0]!.map((won, at) => won !== wins[1]![at])).toEqual([true, true, true, true]);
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
  const { messages: first } = await owner(disk, "a");
  // It still has the queue, and its revisions begin anew.
  await disk.write({ chat: "chat", id: "chat", revision: 4, data: encode({ text: "draft 2", attachments: [], sending: [], queue: [{ id: "next", text: "queued 2", attachments: [], model: "m" }, { id: "last", text: "after it", attachments: [], model: "" }] }) });
  const { messages: later } = await opened(disk, "b", "old");
  const messages = [...first, ...later];
  expect(textsOf(messages).sort()).toEqual(["draft draft 2", converted[0], converted[1], converted[2], "waiting queued 2", converted[3]].sort());
  expect(messages.find(({ text }) => text === "queued 2")?.held).toBe(true);
});

test("an older tab writing the same draft again cannot put it in the queue after an edit", async () => {
  const disk = memoryStorage();
  await before(disk);
  const { records, messages } = await owner(disk, "a");
  const original = messages.find((message) => message.state === "draft");
  if (!original) throw new Error("Missing draft");
  await records.save(original.id, { ...original, text: "edited" });
  await before(disk);
  expect(textsOf((await opened(disk, "b", "old")).messages)).toEqual([converted[0]]);
});

test("what a tab of the version before writes during the turning over is not removed with what was read, also with the same revision", async () => {
  for (const revision of [5, 4]) {
    const values = memoryValues();
    const disk = sealedStorage(plainStorage(values), await key());
    await before(disk);
    let writes = 0;
    const remove: ChatStorage["remove"] = async (shown, ...more) => {
      if (shown.chat === "chat" && !writes++) {
        // That version removes the record when a picture is taken off, and counts from the start again.
        if (revision === 4) await disk.remove({ chat: "chat", any: true });
        await disk.write({ chat: "chat", id: "chat", revision, data: encode({ text: "draft and more", attachments: [], sending: [], queue: [] }) });
      }
      await disk.remove(shown, ...more);
    };
    const { messages, whole } = await opened({ ...disk, remove }, "a");
    expect([whole, textsOf(messages).includes("draft draft and more"), (await disk.heads()).every(({ chat }) => chat.startsWith("item-"))]).toEqual([true, true, true]);
  }
});

test("words that were taken in and had arrived are taken out wherever they stand, and changed ones stay", () => {
  const left = (text: string) => withoutTaken({ text, attachments: [] }, { id: "x", text: "sent", files: [] }).text;
  expect(["sent", "sent\n\nb", "a\n\nsent", "a\n\nsent\n\nb", "sent too\n\nb", "a sent"].map(left)).toEqual(["", "b", "a", "a\n\nb", "sent too\n\nb", "a sent"]);
});

test("a picture that two messages have stays with the one that is left, also if it could not be read at first", async () => {
  const disk = memoryStorage();
  const first = createRecords(disk, "a");
  for (const id of ["x", "y"]) await first.save(id, waiting(id, id, { attachments: [image("pic")] }));
  const { records, messages } = await opened({ ...disk, readBlob: async () => { throw new Error("Busy"); } }, "b");
  expect(textsOf(messages)).toEqual(["waiting x ", "waiting y "]);
  await records.save("y", undefined);
  const again = await opened(disk, "c");
  expect(textsOf(again.messages)).toEqual(["waiting x data:image/png;base64,pic"]);
});

test("one failed read of a picture loses neither it nor the words", async () => {
  const disk = memoryStorage();
  await before(disk);
  let fails = true;
  const storage: ChatStorage = { ...disk, readBlob: async (chat, id) => { if (fails) throw new Error("Busy"); return disk.readBlob(chat, id); } };
  expect((await opened(storage, "a")).whole).toBe(false);
  expect((await disk.heads()).some(({ chat }) => chat === "chat")).toBe(true);
  fails = false;
  expect(textsOf((await owner(storage, "a")).messages).sort()).toEqual(converted);
  // Once more, when it is a record of its own. The words are there, and the picture is as soon as it can be read.
  fails = true;
  const { records, messages } = await opened(storage, "b");
  const message = messages.find(({ id }) => id === "next")!;
  expect(textsOf([message])).toEqual(["waiting queued "]);
  expect(await records.fill(message).then(() => "filled", () => "failed")).toBe("failed");
  fails = false;
  expect(textsOf([await records.fill(message)])).toEqual(["waiting queued data:image/png;base64,pic"]);
});

test("a window that another one went on from writes and removes nothing of it any more", async () => {
  const disk = sealedStorage(plainStorage(memoryValues()), await key());
  const first = createRecords(disk, "a");
  for (const id of ["changed", "gone", "same"]) await first.save(id, waiting(id, id));
  // Its lock was freed while the page was away.
  const { records: second } = await owner(disk, "b");
  await second.save("gone", undefined);
  expect([await first.save("changed", waiting("changed", "late")), await first.save("gone", waiting("gone", "late")), first.isNew(waiting("changed", "late")), first.isNew(waiting("same"))]).toEqual([false, false, true, false]);
  await first.save("same", undefined);
  expect(textsOf((await opened(disk, "c")).messages).sort()).toEqual(["waiting changed", "waiting same"]);
});

test("a takeover that is cut between two writes leaves each message with one window", async () => {
  const disk = memoryStorage();
  const first = createRecords(disk, "a");
  for (const id of ["x", "y", "z"]) await first.save(id, waiting(id, id));
  const second = await opened(disk, "b");
  await second.records.save("y", waiting("y", "y"));
  expect([...await createRecords(disk, "c").windows()].sort()).toEqual(["a", "b"]);
  const third = await owner(disk, "c");
  expect([textsOf(third.messages).sort(), [...await createRecords(disk, "c").windows()]]).toEqual([["waiting x", "waiting y", "waiting z"], []]);
});

test("words that were taken in are never beside those that took them, whichever write is the last", async () => {
  for (const cut of [0, 1, 2]) {
    const disk = memoryStorage();
    const first = createRecords(disk, "a");
    await first.save("old", waiting("old", "first"));
    let left = cut;
    const step = <T extends unknown[], R>(work: (...given: T) => Promise<R>) => async (...given: T): Promise<R> => { if (left-- <= 0) throw new Error("Closed"); return work(...given); };
    const cutOff = (await opened({ ...disk, write: step(disk.write), remove: step(disk.remove) }, "b")).records;
    await cutOff.save("new", draft("first\n\nsecond", { id: "new", replaces: [{ id: "old", text: "first", files: [] }] })).catch(() => {});
    const { records: last, messages } = await opened(disk, "c");
    expect(textsOf(messages)).toEqual(cut ? ["draft first\n\nsecond"] : ["waiting first"]);
    // They go before it does, so they cannot come back then.
    for (const { id } of messages) await last.save(id, undefined);
    expect(await disk.heads()).toEqual([]);
  }
});

test("a damaged record, and one of a newer version, stay as they are and keep no others from being read", async () => {
  const disk = memoryStorage();
  for (const [chat, data] of [["item-x", "damaged"], ["item-y", '{"version":2,"value":{}}'], ["new", "damaged"]] as const) await disk.write({ chat, id: chat, revision: 1, data });
  const records = createRecords(disk, "a");
  await records.save("one", draft("typed"));
  const { messages, whole } = await opened(disk, "b");
  expect([textsOf(messages), whole, (await disk.heads()).map(({ chat }) => chat).sort()]).toEqual([["draft typed"], true, ["item-one", "item-x", "item-y", "new"]]);
  expect(decode<Unsent>((await disk.record("item-one", "item-one"))!.data).text).toBe("typed");
});
