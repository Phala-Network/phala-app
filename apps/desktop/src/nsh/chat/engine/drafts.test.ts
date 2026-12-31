import { expect, test } from "nsh/test";
import { createDrafts, type Kept } from "./drafts";
import { sealedStorage } from "./sealed";
import { type KeyValues, memoryStorage, memoryValues, plainStorage } from "./storage";
import type { Attachment } from "./types";

const key = () => crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
const image = (id: string): Attachment => ({ type: "image", id, name: `${id}.png`, dataUrl: `data:image/png;base64,${id}` });
const kept = (text: string, more: Partial<Kept> = {}): Kept => ({ text, attachments: [], sending: [], queue: [], ...more });
const all = async (values: KeyValues) => (await Promise.all((await values.keys()).map(async (name) => `${name} ${await values.getItem(name)}`))).join("\n");

async function device() {
  const values = memoryValues();
  const secret = await key();
  const stored = new Set<string>();
  /** The app, started once more on the same device. */
  const start = () => createDrafts({ storage: sealedStorage(plainStorage(values), secret), isStored: async (_chat, id) => stored.has(id), isThere: async (_chat, id) => stored.has(id), pause: 1 });
  return { values, stored, start };
}

test("a draft with its pictures survives closing the app, and nothing of it is readable on the device", async () => {
  const { values, start } = await device();
  const drafts = start();
  drafts.keep("chat", kept("secret plan", { attachments: [image("one"), image("two")] }));
  await drafts.flush();
  const raw = await all(values);
  for (const word of ["secret", "one.png", "base64"]) expect(raw.includes(word)).toBe(false);
  expect([...await start().load()]).toEqual([["chat", { text: "secret plan", attachments: [image("one"), image("two")], queue: [], edits: [], joined: [] }]]);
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

test("a sent message comes back unless its chat has stored it", async () => {
  const { stored, start } = await device();
  const sending = [{ id: "m1", chat: "c", text: "first", attachments: [] }, { id: "m2", chat: "c", text: "second", attachments: [image("one")] }];
  const drafts = start();
  drafts.keep("new", kept("third", { sending }));
  await drafts.flush();
  stored.add("m1");
  expect([...await start().load()]).toEqual([["new", { text: "second\n\nthird", attachments: [image("one")], queue: [], edits: [], joined: [sending[1]] }]]);
  stored.add("m2");
  drafts.keep("new", kept("", { sending }));
  await drafts.flush();
  expect([...await start().load()]).toEqual([]);
});

test("an edit that never arrived comes back as one, and as a draft when its message is gone", async () => {
  const { stored, start } = await device();
  const edit = { id: "e1", chat: "chat", text: "other words", attachments: [image("one")], edits: "m1" };
  const drafts = start();
  drafts.keep("chat", kept("draft", { sending: [edit] }));
  await drafts.flush();
  stored.add("m1");
  expect([...await start().load()]).toEqual([["chat", { text: "draft", attachments: [], queue: [], edits: [edit], joined: [] }]]);
  stored.delete("m1");
  expect([...await start().load()]).toEqual([["chat", { text: "other words\n\ndraft", attachments: [image("one")], queue: [], edits: [], joined: [edit] }]]);
  stored.add("e1");
  expect([...await start().load()]).toEqual([["chat", { text: "draft", attachments: [], queue: [], edits: [], joined: [] }]]);
});

test("queued messages keep their order, model and pictures", async () => {
  const { start } = await device();
  const queue = [{ id: "q1", text: "one", attachments: [image("one")], model: "a" }, { id: "q2", text: "two", attachments: [], model: "b" }];
  const drafts = start();
  drafts.keep("chat", kept("", { queue }));
  await drafts.flush();
  expect((await start().load()).get("chat")).toEqual({ text: "", attachments: [], queue, edits: [], joined: [] });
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
  expect((await start().load()).get("new")?.text).toBe("one more");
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
  const drafts = createDrafts({ storage: { ...disk, write }, isStored: async () => false, isThere: async () => false, pause: 1 });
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
