import { expect, test } from "nsh/test";
import { createDrafts, type Kept, type Queued } from "./drafts";
import { sealedStorage } from "./sealed";
import { type ChatStorage, type KeyValues, memoryStorage, memoryValues, plainStorage } from "./storage";
import { encode } from "./stored";
import type { ImagePart } from "./types";

const key = () => crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
const image = (id: string): ImagePart => ({ type: "image", id, name: `${id}.png`, dataUrl: `data:image/png;base64,${id}` });
const kept = (text: string, more: Partial<Kept> = {}): Kept => ({ text, attachments: [], sending: [], queue: [], ...more });
const all = async (values: KeyValues) => (await Promise.all((await values.keys()).map(async (name) => `${name} ${await values.getItem(name)}`))).join("\n");

async function device() {
  const values = memoryValues();
  const secret = await key();
  /** The app, started once more on the same device. */
  const start = () => createDrafts({ storage: sealedStorage(plainStorage(values), secret), pause: 1 });
  return { values, start };
}

test("a draft with its pictures survives closing the app, and nothing of it is readable on the device", async () => {
  const { values, start } = await device();
  const drafts = start();
  drafts.keep("chat", kept("secret plan", { attachments: [image("one"), image("two")] }));
  await drafts.flush();
  const raw = await all(values);
  for (const word of ["secret", "one.png", "base64"]) expect(raw.includes(word)).toBe(false);
  expect([...await start().load()]).toEqual([["chat", kept("secret plan", { attachments: [image("one"), image("two")] })]]);
});

test("a picture that was taken off, and a draft that was emptied, leave nothing behind", async () => {
  const { values, start } = await device();
  const drafts = start();
  drafts.keep("chat", kept("a", { attachments: [image("one"), image("two")] }));
  await drafts.flush();
  drafts.keep("chat", kept("a", { attachments: [image("two")] }));
  await drafts.flush();
  expect(await values.keys()).toEqual(["chat/image/two", "chat/chat"]);
  drafts.keep("chat", kept(" "));
  await drafts.flush();
  expect(await values.keys()).toEqual([]);
});

test("sends on their way survive closing, in order and with their pictures", async () => {
  const { start } = await device();
  const sending = [{ id: "m1", chat: "c", text: "first", attachments: [] }, { id: "m2", chat: "c", text: "second", attachments: [image("one")] }];
  const drafts = start();
  drafts.keep("new", kept("third", { sending }));
  await drafts.flush();
  const again = start();
  expect([...await again.load()]).toEqual([["new", kept("third", { sending })]]);
});

test("queued messages keep their order, model and pictures", async () => {
  const { start } = await device();
  const queue = [{ id: "q1", text: "one", attachments: [image("one")], model: "a" }, { id: "q2", text: "two", attachments: [], model: "b" }];
  const drafts = start();
  drafts.keep("chat", kept("", { queue }));
  await drafts.flush();
  expect((await start().load()).get("chat")).toEqual(kept("", { queue }));
});

test("two tabs that write one draft end with the last one written", async () => {
  const { start } = await device();
  const [one, two] = [start(), start()];
  one.keep("new", kept("one"));
  await one.flush();
  two.keep("new", kept("two"));
  await two.flush();
  one.keep("new", kept("one more"));
  await one.flush();
  const after = (await start().load()).get("new");
  expect([after?.text, after?.queue.map(({ text, held }) => [text, held])]).toEqual(["one more", [["two", true]]]);
});

test("what is typed at the start does not replace a draft that is still being read", async () => {
  const { start } = await device();
  const before = start();
  before.keep("new", kept("old"));
  await before.flush();
  const after = start();
  const found = after.load();
  after.keep("new", kept("typed"));
  await after.flush();
  expect((await found).get("new")?.text).toBe("old");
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

test("a replacement right behind a write that fails is not taken for written", async () => {
  const disk = memoryStorage();
  let full = false;
  const write = async (record: Parameters<typeof disk.write>[0]) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (full) throw new Error("No room.");
    return disk.write(record);
  };
  const drafts = createDrafts({ storage: { ...disk, write }, pause: 1 });
  drafts.keep("chat", kept("secret plan"));
  await drafts.flush();
  full = true;
  drafts.keep("chat", kept("secret plan, longer"));
  void drafts.flush();
  expect(await drafts.replace("chat", kept("plan")).then(() => "written", () => "failed")).toBe("failed");
  full = false;
  await drafts.replace("chat", kept("plan"));
  expect((await drafts.load()).get("chat")?.text).toBe("plan");
});

test("a receipt racing with a write retries both replacement and deletion on the newest revision", async () => {
  for (const text of ["", "kept"]) {
    const disk = memoryStorage();
    const message = { id: "m", chat: "chat", text: "sent", attachments: [image("old")] };
    const writer = createDrafts({ storage: disk });
    await writer.replace("chat", kept(text, { sending: [message] }));
    let race = true;
    const other = kept("newer", { attachments: [image("new")], sending: [message] });
    const interrupt = async () => {
      if (!race) return;
      race = false;
      await writer.replace("chat", other);
    };
    const reader = createDrafts({ storage: {
      ...disk,
      write: async (record) => { await interrupt(); await disk.write(record); },
      remove: async (shown) => { await interrupt(); await disk.remove(shown); },
    } });
    await reader.load();
    await reader.replace("chat", kept(text));
    expect((await reader.load()).get("chat")).toEqual({ ...other, sending: [] });
    expect(await disk.readBlob("chat", "old")).toBe(undefined);
  }
});

test("the previous sealed format restores the draft, research, picture, edit and queue", async () => {
  const secret = await key();
  const values = memoryValues();
  const storage = sealedStorage(plainStorage(values), secret);
  const part = image("legacy");
  const value = kept("draft", {
    research: true, attachments: [part],
    sending: [{ id: "edit", edits: "original", chat: "chat", text: "changed", attachments: [] }],
    queue: [{ id: "next", text: "queued", attachments: [], model: "m" }],
  });
  await storage.writeBlob("chat", part.id, part.dataUrl);
  await storage.write({ chat: "chat", id: "chat", revision: 1, data: JSON.stringify({ version: 1, value: { ...value, attachments: [{ ...part, dataUrl: "" }] } }) });
  const reopened = createDrafts({ storage: sealedStorage(plainStorage(values), secret) });
  expect((await reopened.load()).get("chat")).toEqual(value);
});

/** A device whose main record of the chat can fail to open, and that can close before its next removal or any write. */
function unsteady() {
  const disk = memoryStorage();
  const now = { unreadable: false, closesAt: undefined as "write" | "remove" | undefined };
  const locks = new Map<string, Promise<void>>();
  const closes = (at: "write" | "remove") => { if (now.closesAt === at) throw new Error("Closed"); };
  const storage: ChatStorage = {
    ...disk,
    alone: (place, work) => {
      const done = (locks.get(place) ?? Promise.resolve()).then(work);
      locks.set(place, done.catch(() => {}));
      return done;
    },
    heads: async () => (await disk.heads()).filter(({ chat }) => !now.unreadable || chat !== "chat"),
    record: async (chat, id) => { if (now.unreadable && chat === "chat") throw new Error("Does not open"); return disk.record(chat, id); },
    write: async (record) => { closes("write"); await disk.write(record); },
    remove: async (shown) => { closes("remove"); await disk.remove(shown); },
  };
  const start = () => createDrafts({ storage, pause: 1 });
  const open = async () => {
    const drafts = start();
    const found = (await drafts.load()).get("chat") ?? kept("");
    return { drafts, found, save: async (value: Kept) => { drafts.keep("chat", value); await drafts.flush(); } };
  };
  const places = async () => (await disk.heads()).map(({ chat }) => chat).sort();
  return { disk, now, open, places };
}
const queued = (id: string, more: Partial<Queued> = {}): Queued => ({ id, model: "m", text: id, attachments: [], ...more });
const shown = ({ text, sending, queue }: Kept) => [text, sending.map((item) => item.text), queue.map((item) => item.text)];

test("what was written while the record did not open is joined with it once it does, with its pictures", async () => {
  const { now, open, places, disk } = unsteady();
  const first = await open();
  await first.save(kept("before", { queue: [queued("waits"), queued("goes")] }));
  // The same window goes on over a read that fails: one is sent and arrives, one is new.
  now.unreadable = true;
  await first.save(kept("typed", { attachments: [image("one")], queue: [queued("waits"), queued("new")] }));
  expect(await places()).toEqual(["chat", "recovery-chat"]);
  now.unreadable = false;
  const next = await open();
  expect([shown(next.found), next.found.attachments]).toEqual([["typed", [], ["waits", "new"]], [image("one")]]);
  expect([await places(), await disk.readBlob("recovery-chat", "one")]).toEqual([["chat"], undefined]);
  // What is sent from there stays away.
  await next.save(kept("", { queue: [queued("waits")] }));
  expect(shown((await open()).found)).toEqual(["", [], ["waits"]]);
});

test("a window that never saw the record shows both once it opens, also from a place beside it that an earlier version saved", async () => {
  for (const earlier of [false, true]) {
    const { disk, now, open, places } = unsteady();
    await (await open()).save(kept("there before", { queue: [queued("waits"), ...earlier ? [queued("gone")] : []] }));
    const gone = { chat: "chat", id: "gone", text: "gone", attachments: [] };
    if (earlier) await disk.write({ chat: "recovery-chat", id: "recovery-chat", revision: 1, data: encode(kept("typed", { sending: [gone] })) });
    else {
      now.unreadable = true;
      await (await open()).save(kept("typed"));
      now.unreadable = false;
    }
    const { found, save } = await open();
    expect([shown(found), found.queue.at(-1)?.held]).toEqual([["typed", earlier ? ["gone"] : [], ["waits", "there before"]], true]);
    await save({ ...found, text: "", sending: [], queue: [] });
    expect([shown((await open()).found), await places()]).toEqual([["", [], []], []]);
  }
});

test("words sent while the record did not open stay away when it opens", async () => {
  const { now, open, places } = unsteady();
  const { save } = await open();
  await save(kept("question", { queue: [queued("next")] }));
  now.unreadable = true;
  await save(kept(""));
  expect(shown((await open()).found)).toEqual(["", [], []]);
  now.unreadable = false;
  expect(shown((await open()).found)).toEqual(["", [], []]);
  await save(kept("more"));
  await save(kept(""));
  expect(await places()).toEqual([]);
});

test("words that one window sent while another wrote beside the record stay away when it opens", async () => {
  const { now, open } = unsteady();
  const [left, right] = [await open(), await open()];
  const before = kept("question", { draftId: "d", queue: [queued("goes"), queued("waits")] });
  await left.save(before);
  now.unreadable = true;
  await right.save(kept("typed"));
  await left.save({ ...before, text: "", draftId: undefined, queue: [queued("waits")] });
  now.unreadable = false;
  expect(shown((await open()).found)).toEqual(["typed", [], ["waits"]]);
});

test("a draft that another window put aside beside the record is still there when it opens", async () => {
  const { now, open } = unsteady();
  const [left, right] = [await open(), await open()];
  await left.save(kept("first", { draftId: "d" }));
  now.unreadable = true;
  await left.save(kept("first", { draftId: "d" }));
  await right.save(kept("second"));
  now.unreadable = false;
  expect(shown((await open()).found)).toEqual(["second", [], ["first"]]);
});

test("closing at any step of the join loses no words and brings none back", async () => {
  for (const closesAt of ["write", "remove"] as const) for (const sent of ["", "typed since"]) {
    const { now, open, places } = unsteady();
    const first = await open();
    await first.save(kept("before", { queue: [queued("waits")] }));
    now.unreadable = true;
    await first.save(kept("typed", { queue: [queued("waits")] }));
    now.unreadable = false;
    now.closesAt = closesAt;
    await open();
    expect(await places()).toEqual(["chat", "recovery-chat"]);
    now.closesAt = undefined;
    const second = await open();
    expect(shown(second.found)).toEqual(["typed", [], ["waits"]]);
    await second.save(kept(sent));
    expect([closesAt, shown((await open()).found)]).toEqual([closesAt, [sent, [], []]]);
  }
});

test("a place that was joined and emptied stays so while the one beside it can be neither read nor removed", async () => {
  const { disk, now, open } = unsteady();
  const first = await open();
  await first.save(kept("before"));
  now.unreadable = true;
  await first.save(kept("typed"));
  now.unreadable = false;
  now.closesAt = "remove";
  await open();
  now.closesAt = undefined;
  const beside = disk.record;
  let fails = true;
  disk.record = async (chat, id) => { if (fails && chat === "recovery-chat") throw new Error("Does not open"); return beside(chat, id); };
  const second = await open();
  await second.save(kept(""));
  fails = false;
  expect(shown((await open()).found)).toEqual(["", [], []]);
});

test("two windows that start when the record opens again join it once, and both go on", async () => {
  const { now, open, places } = unsteady();
  const first = await open();
  await first.save(kept("before", { queue: [queued("waits")] }));
  now.unreadable = true;
  await (await open()).save(kept("typed"));
  now.unreadable = false;
  const [left, right] = await Promise.all([open(), open()]);
  const both = ["typed", [], ["waits", "before"]];
  expect([shown(left.found), shown(right.found), await places()]).toEqual([both, both, ["chat"]]);
  // One sends the draft, the other changes what waits.
  await left.save({ ...left.found, text: "" });
  await right.save({ ...right.found, queue: right.found.queue.map((item) => item.id === "waits" ? { ...item, text: "changed" } : item) });
  expect(shown((await open()).found)).toEqual(["", [], ["changed", "before"]]);
});

test("a queued message that another window changed meanwhile keeps the change when the places are joined", async () => {
  const { now, open } = unsteady();
  const [left, right] = [await open(), await open()];
  await left.save(kept("", { queue: [queued("waits")] }));
  now.unreadable = true;
  await left.save(kept("typed", { queue: [queued("waits")] }));
  now.unreadable = false;
  // The read failed once: the other window gets through.
  await right.save(kept("", { queue: [queued("more")] }));
  expect(shown((await open()).found)).toEqual(["typed", [], ["waits", "more"]]);
});
