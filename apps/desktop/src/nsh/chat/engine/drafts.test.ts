import { expect, test } from "nsh/test";
import { createDrafts, type Kept } from "./drafts";
import { sealedStorage } from "./sealed";
import { type KeyValues, memoryStorage, memoryValues, plainStorage } from "./storage";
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
