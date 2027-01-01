import { expect, test } from "nsh/test";
import { fromBase64 } from "../service/bytes";
import { readExport } from "./import";
import { device, readPackage } from "./old-chats-device";
import { toJson } from "./history";
import { history, type OldData, required, openedChat, plainChat, said } from "./old-chats-fixture";
import { type ChatStorage, memoryStorage } from "./storage";
import { offered } from "./trial";
import { ChatError } from "./types";

offered.oldChats = true;

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const one = [said("m1", null, "user", "Hi", { files: [{ type: "image", url: PNG }] }), said("m2", "m1", "assistant", "Hello")] as const;
const more = [...one, said("m3", "m2", "user", "How are you?"), said("m4", "m3", "assistant", "Well")];
const trip = (messages: readonly [string, Record<string, unknown>][], about = {}) => plainChat("trip", "Trip", { history: history(...messages) }, about);
const work = openedChat("work", "Work", history(said("w1", null, "user", "Plan"), said("w2", "w1", "assistant", "Yes")));

test("while it is switched off nothing comes over, and nothing is written", async () => {
  const storage = memoryStorage();
  const { engine, move } = await device(storage);
  offered.oldChats = false;
  try {
    await expect(move({ chats: [work] })).rejects.toThrow();
  } finally {
    offered.oldChats = true;
  }
  expect([await storage.heads(), engine.state().conversations.filter(({ title }) => title)]).toEqual([[], []]);
  engine.dispose();
});

test("two accounts of the old app that have a chat and a folder of the same id keep both", async () => {
  const { engine, move, titles } = await device(memoryStorage());
  const of = (id: string, title: string, folder: string): OldData => ({
    chats: [plainChat("same", title, { history: history(said("m1", null, "user", title)) }, { folder_id: "f" })], more: { "folders.json": [{ id: "f", name: folder, created_at: 1 }] }, manifest: { account: { id, email: "" } },
  });
  await move(of("user_1", "Mine", "Sea"));
  expect(await move(of("user_2", "Theirs", "Land"))).toMatchObject({ added: 1, leftOut: [] });
  expect([titles(), engine.state().projects.map(({ name }) => name).sort()]).toEqual([["Mine", "Theirs"], ["Land", "Sea"]]);
  engine.dispose();
});

test("a chat and a folder that were deleted here stay away when the service has forgotten them and the account key is another", async () => {
  const storage = memoryStorage();
  const data: OldData = { chats: [trip(one, { folder_id: "sea" }), work], more: { "folders.json": [{ id: "sea", name: "Sea", created_at: 1 }] } };
  const first = await device(storage);
  await first.move(data);
  first.engine.remove(required(first.chats().find((c) => c.title === "Trip")).id);
  await first.engine.removeProject(required(first.engine.state().projects[0]).id);
  await first.engine.saved();
  first.engine.dispose();
  // Under another key every name gives another id.
  const again = await device({ ...storage, idFor: (name) => storage.idFor("other key " + name) });
  expect(await again.move(data)).toMatchObject({ added: 0, messages: 0, projects: 0, leftOut: [{ title: "Trip", why: "deleted" }] });
  expect([again.titles(), again.engine.state().projects, again.engine.state().history.unreadable]).toEqual([["Work"], [], 0]);
  again.engine.dispose();
});


test("break at every write, resume with a later clock, then do no writes", async () => {
  const data = { chats: [trip(more)] };
  const old = await readPackage(data);
  for (let fail = 0; fail < 10; fail++) {
    let count = 0;
    const storage = memoryStorage();
    const next = () => { if (count++ === fail) throw new ChatError("network", "Interrupted"); };
    const faults: ChatStorage = { ...storage, write: async (record) => { next(); await storage.write(record); },
      writeBlob: async (...args) => { next(); await storage.writeBlob(...args); } };
    const initial = await device(faults);
    await initial.move(data);
    initial.engine.dispose();
    const again = await device(storage);
    const later = await readPackage(data, { now: 1_900_000_000_000 });
    const move = (file: typeof old) => again.engine.moveChats(file, new Set(), new AbortController().signal, () => {});
    expect((await move(later)).leftOut).toEqual([]);
    expect(again.titles()).toEqual(["Trip"]);
    expect((await again.open()).messages).toHaveLength(4);
    const before = await storage.heads();
    expect((await move(old)).same).toBe(1);
    expect(await storage.heads()).toEqual(before);
    again.engine.dispose();
  }
});

test("read-back rejects wrong parent, order, model, selected id, text, picture and title before publication", async () => {
  const faults: Record<string, (s: string) => string> = {
    parent: (s) => s.replace(/"parentId":"[^"]+"/, '"parentId":"wrong"'),
    order: (s) => s.replace('"order":0', '"order":9'),
    model: (s) => s.replace('"model":"old/model"', '"model":"other"'),
    selected: (s) => s.replace(/"":"[^"]+"/, '"":"wrong"'),
    text: (s) => s.replace("Hello", "Bye"), title: (s) => s.replace("Trip", "Trap"), picture: (s) => s,
  };
  for (const [name, spoil] of Object.entries(faults)) {
    const storage = memoryStorage();
    const wrong = await device({ ...storage, stored: async (id) => (await storage.records([id])).map((r) => ({ ...r, data: spoil(r.data) })),
      storedBlob: async (chat, id) => name === "picture" ? "wrong" : storage.readBlob(chat, id) });
    for (let n = 0; n < 2; n++) expect([name, (await wrong.move({ chats: [trip(one)] })).leftOut]).toEqual([name, [{ title: "Trip", why: "differs" }]]);
    expect((await device(storage)).titles()).toEqual([]);
  }
});

test("a lost service picture makes one separate recovery copy, a deleted reply stays deleted", async () => {
  const storage = memoryStorage();
  const first = await device(storage);
  const data = { chats: [trip(one)] };
  await first.move(data);
  const chat = await first.open();
  const picture = required(chat.messages[0]?.parts.find((p) => p.type === "image"));
  await storage.removeBlob(chat.id, picture.id);
  const plan = await first.engine.previewOld(await readPackage(data));
  expect(plan[0]?.separate).toBe(true);
  expect(await first.move(data)).toMatchObject({ added: 1, separate: ["Trip"] });
  expect(await first.move(data)).toMatchObject({ added: 0, same: 1 });
  expect(first.titles()).toEqual(["Trip", "Trip"]);
});

test("partial backups lose the old identity, disabled restore cleans up an interrupted summary without a ledger", async () => {
  const source = await device(memoryStorage());
  await source.move({ chats: [trip(one)] });
  const chat = await source.open();
  const read = (text: string) => required(readExport(JSON.parse(text), { newId: () => crypto.randomUUID(), now: 1, missing: () => "?" })?.chats[0]);
  const backup = (partial = false) => toJson([chat], [], { instructions: "" }, 1, partial ? new Set([chat.id]) : undefined);
  expect(read(backup(true)).imported?.from).toBe("Phala");
  expect(read(backup().replace(PNG, "broken")).imported?.from).toBe("Phala");
  const restored = read(backup());
  expect(restored.imported?.digest).toBe(chat.imported?.digest);
  const storage = memoryStorage();
  const other = await device({ ...storage, write: async (r) => { if (r.id === restored.id) throw new ChatError("network", "Interrupted"); await storage.write(r); } });
  offered.oldChats = false;
  try {
    await other.engine.importChats([restored], [], new AbortController().signal, () => {});
    expect(await storage.slots?.()).toEqual([]);
  } finally { offered.oldChats = true; }
  const third = await device(storage);
  await third.engine.importChats([restored], [], new AbortController().signal, () => {});
  third.engine.remove(restored.id);
  await third.engine.saved();
  expect((await third.move({ chats: [trip(one)] })).leftOut[0]?.why).toBe("deleted");
});

test("changed chat after a deleted chat is offered off, same identity after bin expiry is skipped", async () => {
  const storage = memoryStorage();
  const first = await device(storage);
  const file = { chats: [trip(one)] };
  await first.move(file);
  const id = required(first.chats()[0]).id;
  await first.engine.bin(id);
  expect((await first.move(file)).leftOut[0]?.why).toBe("binned");
  await storage.remove({ chat: id });
  const second = await device(storage);
  expect((await second.move(file)).leftOut[0]?.why).toBe("deleted");
  const changed = { chats: [trip(more)] };
  expect((await second.engine.previewOld(await readPackage(changed)))[0]?.ask).toBe(true);
  expect((await second.move(changed)).leftOut[0]?.why).toBe("declined");
  expect(second.titles()).toEqual([]);
  expect(await second.move(changed, undefined, undefined, new Set(["chat:trip"]))).toMatchObject({ added: 1, leftOut: [] });
  expect(second.titles()).toEqual(["Trip"]);
});

test("the moves slot counts and two concurrent projects never replace one another or hide missing bytes", async () => {
  const storage = memoryStorage();
  const full = await device({ ...storage, slots: async () => Array.from({ length: 19999 }, (_, i) => String(i)) });
  await expect(full.move({ chats: [work] })).rejects.toThrow("too many");
  const limited = await device({ ...storage, capacity: async () => ({ bytes: 4096 * 3, deleted: 0 }) });
  await expect(limited.move({ chats: [work] })).rejects.toThrow("too many");
  expect(await storage.heads()).toEqual([]);
  const data = (content: string) => ({ chats: [], more: { "folders.json": [{ id: "f", name: "Work", data: { files: [{ name: "x", content }] } }] } });
  const a = await device(storage);
  const b = await device(storage);
  await Promise.all([a.move(data("Paris")), b.move(data("Porto"))]);
  const again = await device(storage);
  const { projects } = await again.engine.wholeProjects();
  expect(projects.map((p) => p.files[0]?.text).sort()).toEqual(["Paris", "Porto"]);
  const paris = required(projects.find((p) => p.files[0]?.text === "Paris"));
  await storage.removeBlob(paris.id, required(paris.files[0]).id);
  expect((await again.move(data("Paris"))).folders).toEqual([{ name: "Work", why: "differs" }]);
});


test("interrupted picture A then B, followed by A again, never shares a blob", async () => {
  const storage = memoryStorage();
  const file = (bytes: string) => ({ chats: [trip([said("m1", null, "user", "Look", { files: [{ type: "image", id: "same" }] })])],
    bytes: { same: Uint8Array.from(atob(required(bytes.split(",")[1])), (one) => one.charCodeAt(0)) } });
  const B = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
  const broken = await device({ ...storage, writeBlob: async (...blob) => { await storage.writeBlob(...blob); throw new ChatError("network", "Gone"); } });
  expect((await broken.move(file(PNG))).whole).toBe(false);
  const next = await device(storage);
  for (const bytes of [B, B, PNG]) await next.move(file(bytes));
  await next.engine.readAll();
  expect(next.chats().map((chat) => chat.messages[0]?.parts[0])).toMatchObject([{ dataUrl: B }, { dataUrl: PNG }]);
});

test("a later local message cannot hide a lost imported reply", async () => {
  const storage = memoryStorage();
  const first = await device(storage);
  const data = { chats: [trip(one)] };
  await first.move(data);
  const chat = await first.open();
  const again = await device({ ...storage, stored: async (id) => {
    const saved = await storage.records([id]);
    if (id !== chat.id) return saved;
    return saved.map((r) => r.id !== chat.messages[1]?.id ? r : {
      ...r, data: r.data.replace('"order":0,', '').replace('"Hello"', '"Local reply"'),
    });
  } });
  expect(await again.move(data)).toMatchObject({ added: 1, same: 0, separate: ["Trip"] });
});

test("a break in the second project reports the first, then retries only the unfinished one", async () => {
  const storage = memoryStorage();
  const folders = ["Sea", "Land"].map((name) => ({ id: name, name, data: { files: [{ name: "x", content: name }] } }));
  const file = { chats: [], more: { "folders.json": folders } };
  const first = await device({ ...storage, write: async (r) => {
    if (r.data.includes('"name":"Land"')) throw new ChatError("network", "Disconnected");
    await storage.write(r);
  } });
  expect(await first.move(file)).toMatchObject({ whole: false, projects: 1 });
  const next = await device(storage);
  expect(await next.move(file)).toMatchObject({ whole: true, projects: 1 });
  expect(next.engine.state().projects.map((p) => p.name).sort()).toEqual(["Land", "Sea"]);
});

const runOn = (on: Awaited<ReturnType<typeof device>>, old: Awaited<ReturnType<typeof readPackage>>) =>
  on.engine.moveChats(old, new Set(), new AbortController().signal, () => {});

for (const mode of ["language", "picture", "project"]) {
  test("two interrupted attempts recover after a change of " + mode, async () => {
    const file = { type: "image", id: "x", name: "a.png" };
    const data: OldData = {
      chats: [trip([said("m1", null, "user", "Look", { files: [file] }), one[1]], { folder_id: "f" })],
      more: { "folders.json": [{ id: "f", name: "Sea" }] },
      bytes: mode === "picture" ? { x: new Uint8Array([0]) } : {},
    };
    const storage = memoryStorage();
    const broken = { ...storage, write: async (r: Parameters<ChatStorage["write"]>[0]) => {
      if (r.revision === 2) throw new ChatError("network", "Interrupted");
      await storage.write(r);
    } };
    const first = await device(broken);
    const picture = fromBase64(PNG.slice(PNG.indexOf(",") + 1));
    const changed = fromBase64("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=");
    expect((await runOn(first, await readPackage(data, { shrink: async () => picture }))).whole).toBe(false);
    if (mode === "project") {
      await first.engine.removeProject(required(first.engine.state().projects[0]).id);
      await first.engine.saved();
    }
    first.engine.dispose();
    const retry = await readPackage(data, { now: 1900000000000, ...(mode === "language" && { missing: () => "[fehlt]" }), shrink: async () => changed });
    const second = await device(broken);
    expect((await runOn(second, retry)).whole).toBe(false);
    second.engine.dispose();
    const last = await device(storage);
    expect(await runOn(last, retry)).toMatchObject({ added: 1, leftOut: [] });
    expect(await runOn(last, retry)).toMatchObject({ same: 1, added: 0 });
    expect(last.titles()).toEqual(["Trip"]);
    const saved = await last.open();
    if (mode === "project") expect(saved.project).toBe(undefined);
    else expect(saved.messages[0]?.parts).toMatchObject(required(retry.chats[0]).messages[0]?.parts.map((p) => p.type === "image" ? { dataUrl: p.dataUrl } : p));
    last.engine.dispose();
  });
}

test("two devices with different clocks can verify the same chat", async () => {
  const storage = memoryStorage();
  const files = await Promise.all([1800000000000, 1800000000005].map((now) => readPackage({ chats: [trip(one)] }, { now })));
  const devices = await Promise.all([device(storage), device(storage)]);
  const results = await Promise.all(devices.map((on, i) => runOn(on, required(files[i]))));
  expect(results.map((r) => r.leftOut)).toEqual([[], []]);
  expect((await device(storage)).titles()).toEqual(["Trip"]);
});

test("a changed deleted project needs its own opt-in even if the old chat id matches", async () => {
  const on = await device(memoryStorage());
  const folder = (content: string) => ({ chats: [], more: { "folders.json": [{ id: "trip", name: "Sea", data: { files: [{ name: "x", content: "secret" }, { name: "y", content }] } }] } });
  await on.move(folder("1"));
  await on.engine.removeProject(required(on.engine.state().projects[0]).id);
  await on.engine.saved();
  const changed = folder("2");
  expect((await on.engine.previewOld(await readPackage(changed)))[0]?.ask).toBe(true);
  expect((await on.move(changed, undefined, undefined, new Set(["chat:trip"]))).folders).toEqual([{ name: "Sea", why: "declined" }]);
  expect(on.engine.state().projects).toHaveLength(0);
  expect((await on.move(changed, undefined, undefined, new Set(["folder:trip"]))).projects).toBe(1);
});

test("a newer reader recovering a turn leaves the original complete chat alone", async () => {
  const storage = memoryStorage();
  const on = await device(storage);
  await on.move({ chats: [trip(one)] });
  const later = await readPackage({ chats: [trip(one)] });
  required(later.chats[0]).messages = required((await readPackage({ chats: [trip(more)] })).chats[0]).messages;
  expect(await runOn(on, later)).toMatchObject({ added: 0, same: 1, separate: [] });
  expect((await on.open()).messages).toHaveLength(2);
});

test("a project published after preview uses its original place on both devices", async () => {
  const storage = memoryStorage();
  const data = { chats: [], more: { "folders.json": [{ id: "f", name: "Sea", data: { files: [{ name: "x", content: "Tide" }] } }] } };
  const first = await device({ ...storage, writeBlob: async (...args) => {
    await storage.writeBlob(...args);
    throw new ChatError("network", "Interrupted");
  } });
  expect((await first.move(data)).whole).toBe(false);
  first.engine.dispose();
  const a = await device(storage);
  const b = await device({ ...storage, capacity: async () => {
    expect((await a.move(data)).projects).toBe(1);
    return { bytes: 1_000_000, deleted: 0 };
  } });
  const result = await b.move(data);
  expect(result.abandoned).toBe(undefined);
  expect(result.folders).toEqual([]);
  expect(result.projects).toBe(0);
  expect(b.engine.state().projects.map(({ name }) => name)).toEqual(["Sea"]);
  a.engine.dispose();
  b.engine.dispose();
});
