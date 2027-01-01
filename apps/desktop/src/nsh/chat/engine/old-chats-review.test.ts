// What was once lost, doubled or said wrongly when old chats were taken over, each from its own example.
import { expect, test } from "nsh/test";
import { zipOf } from "../documents/zip-fixture";
import { fromBase64 } from "../service/bytes";
import { toJson } from "./history";
import { readExport } from "./import";
import { device, linesOf, readPackage, shownIn } from "./old-chats-device";
import { history, type OldData, required, openedChat, plainChat, said } from "./old-chats-fixture";
import { type ChatRecord, type ChatStorage, memoryStorage } from "./storage";
import { attachmentsOf, textOf, versionsOf } from "./tree";
import { offered } from "./trial";
import { ChatError } from "./types";

offered.oldChats = true;

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
/** Two pictures: the second has one more byte at its end. */
const [A, B] = [fromBase64(PNG), Uint8Array.from([...fromBase64(PNG), 0])];
const where = said("m1", null, "user", "Where?");
const answer = (text: string, more = {}) => said("m2", "m1", "assistant", text, more);
const follow = (text: string) => said("m3", "m2", "user", text);
const chat = (...messages: [string, Record<string, unknown>][]) => plainChat("a", "Trip", { history: history(...messages) });
const at = (id: string) => ({ type: "image", id, url: `/api/v1/files/${id}/content` });
const text = (id: string, name: string, content: string) => ({ id, filename: name, meta: { content_type: "text/plain" }, text: content });
const nothingLost = { losses: {}, lost: [], unread: [] };
/** Moves these one after the other, and reads the chat on a fresh device. */
async function after(...files: OldData[]) {
  const storage = memoryStorage();
  const first = await device(storage);
  const moved = [];
  for (const file of files) moved.push(await first.move(file));
  first.engine.dispose();
  const again = await device(storage);
  const chat = await again.open("Trip");
  return { storage, moved, chat, again };
}
/** What the account has of a chat after an export of ours was imported into another one. */
async function restored(from: Awaited<ReturnType<typeof device>>, storage: ChatStorage) {
  const [{ chats }, { projects }] = [await from.engine.readWhole(), await from.engine.wholeProjects()];
  const other = await device(storage);
  const read = required(readExport(JSON.parse(toJson(chats, projects, { instructions: "" }, 1)), { newId: () => crypto.randomUUID(), now: 1, missing: () => "" }));
  await other.engine.importChats(read.chats, read.projects, new AbortController().signal, () => {});
  return other;
}

test("a changed chat comes separately beside Paris with the Lisbon follow-up", async () => {
  const { again, moved } = await after({ chats: [chat(where, answer("Paris"))] }, { chats: [chat(where, answer("Lisbon"), follow("Which part of Lisbon?"))] });
  await again.engine.readAll();
  expect(again.chats().map(linesOf).flat().sort()).toEqual(["Where? > Lisbon > Which part of Lisbon?", "Where? > Paris"]);
  expect(moved[1]?.separate).toEqual(["Trip"]);
});

test("a follow-up stays under its own answer with two copies in one chat, and under a merged answer", async () => {
  const both = openedChat("a", "Trip", history(where, answer("Lisbon"), follow("Which part of Lisbon?")), { history: history(where, answer("Paris"), follow("Which part of Paris?")) });
  expect(linesOf((await after({ chats: [both] })).chat)).toEqual(["Where? > Lisbon > Which part of Lisbon?", "Where? > Paris > Which part of Paris?"]);
  const merged = chat(where, answer("Lisbon", { merged: { status: true, content: "Lisbon or Porto" } }), follow("Which of the two?"));
  expect(linesOf((await after({ chats: [merged] })).chat)).toEqual(["Where? > Lisbon", "Where? > Lisbon or Porto > Which of the two?"]);
});

test("two whole answers, or two pictures, under one id are both kept, and so is a message that only one of the lists has", async () => {
  const pay = openedChat("a", "Trip", history(where, answer("Pay 100")), { history: history(where, answer("Pay 10")) });
  const pictured = (id: string) => history(said("m1", null, "user", "Look", { files: [at(id)] }));
  const pictures = openedChat("b", "Pictures", pictured("A"), { history: pictured("B") });
  const line = plainChat("c", "Line", { history: history(where, answer("Lisbon")), messages: [{ ...where[1] }, { ...answer("Lisbon")[1] }, { ...follow("Thanks")[1] }] });
  const data = { chats: [pay, pictures, line], files: [{ id: "A", filename: "a.png" }, { id: "B", filename: "b.png" }], bytes: { A, B } };
  const { again, chat: now } = await after(data);
  expect(linesOf(now)).toEqual(["Where? > Pay 100", "Where? > Pay 10"]);
  expect((await again.open("Pictures")).messages.flatMap(attachmentsOf).map(({ name }) => name).sort()).toEqual(["a.png", "b.png"]);
  expect(linesOf(await again.open("Line"))).toEqual(["Where? > Lisbon > Thanks"]);
  expect(await readPackage(data)).toMatchObject(nothingLost);
});

test("an answer that was here is not added again when a copy with another one is unlocked later, and a reply that broke off is no version", async () => {
  const unlocked = openedChat("a", "Trip", history(where, answer("Lisbon")), { history: history(where, answer("Paris")) });
  const { moved, again } = await after({ chats: [chat(where, answer("Paris"))] }, { chats: [unlocked] }, { chats: [unlocked] });
  await again.engine.readAll();
  expect([again.chats().map(linesOf).flat().sort(), moved.map(({ messages }) => messages)]).toEqual([["Where? > Lisbon", "Where? > Paris", "Where? > Paris"], [2, 3, 0]]);
  const broken = openedChat("a", "Trip", history(where, answer("Lisbon is")), { history: history(where, answer("Lis", { done: false })) });
  expect(linesOf((await after({ chats: [broken] })).chat)).toEqual(["Where? > Lisbon is"]);
});

test("a picture that only the second file has comes into its place", async () => {
  const file = (bytes: Record<string, Uint8Array>) => ({ chats: [chat(said("m1", null, "user", "Look", { files: [at("A"), at("B")] }))], files: [{ id: "A", filename: "a.png" }, { id: "B", filename: "b.png" }], bytes });
  const { moved, again } = await after(file({ A }), file({ B }), file({ A }));
  expect(moved.map(({ added, same, messages }) => [added, same, messages])).toEqual([[1, 0, 1], [1, 0, 1], [0, 1, 0]]);
  await again.engine.readAll();
  expect(again.chats().map((one) => one.messages.flatMap(attachmentsOf).map(({ name }) => name))).toEqual([["a.png"], ["b.png"]]);
});

test("a reply that was deleted after our own export came back is not brought back by the old file", async () => {
  const file = { chats: [chat(where, answer("Paris"))] };
  const first = await device(memoryStorage());
  await first.move(file);
  const storage = memoryStorage();
  const other = await restored(first, storage);
  const paris = required((await other.open("Trip")).messages[1]);
  other.engine.select((await other.open("Trip")).id);
  await other.engine.erase(paris.id, false);
  await other.engine.saved();
  const again = await device(storage);
  expect(await again.move(file)).toMatchObject({ added: 0, messages: 0, leftOut: [], preserved: ["Trip"], whole: true });
  expect(linesOf(await again.open())).toEqual(["Where?"]);
  // And through one more export.
  const third = await restored(again, memoryStorage());
  await third.move(file);
  expect(linesOf(await third.open())).toEqual(["Where?"]);
});

test("another answer under the id of a deleted one is a new one", async () => {
  const storage = memoryStorage();
  const first = await device(storage);
  await first.move({ chats: [chat(where, answer("Paris"))] });
  const now = await first.open("Trip");
  first.engine.select(now.id);
  await first.engine.erase(required(now.messages[1]).id, false);
  await first.engine.saved();
  const data = { chats: [chat(where, answer("Lisbon"))] };
  expect((await first.move(data)).leftOut).toEqual([{ title: "Trip", why: "declined" }]);
  expect(await first.move(data, undefined, undefined, new Set(["chat:a"]))).toMatchObject({ added: 1, messages: 2 });
  expect(linesOf(await first.open())).toEqual(["Where?"]);
});

test("a chat and a folder show only once it is noted that they came, so what is deleted stays deleted after the service forgot it", async () => {
  const data: OldData = { chats: [plainChat("a", "Trip", { history: history(where, answer("Paris")) }, { folder_id: "f" })], more: { "folders.json": [{ id: "f", name: "Sea", created_at: 1 }] } };
  let isBroken = false;
  const storage = memoryStorage();
  const isNote = ({ data: content }: ChatRecord) => content.includes('"place":');
  const breaking = await device({ ...storage, write: async (record) => { if (isBroken && isNote(record)) throw new ChatError("network", "Gone."); await storage.write(record); } });
  isBroken = true;
  await breaking.move(data).catch(() => undefined);
  const [chats, projects] = [breaking.titles().length, breaking.engine.state().projects.length];
  // What shows now is deleted, and no mark of it is left.
  for (const one of breaking.chats()) breaking.engine.remove(one.id);
  for (const one of breaking.engine.state().projects) await breaking.engine.removeProject(one.id);
  await breaking.engine.saved();
  isBroken = false;
  const again = await device(storage);
  const moved = await again.move(data);
  // Either it showed and was deleted, or it did not show and comes now.
  expect([again.titles(), again.engine.state().projects.length]).toEqual([chats ? [] : ["Trip"], projects ? 0 : 1]);
  expect(moved.whole).toBe(true);
  again.engine.remove(required(again.chats()[0]).id);
  await again.engine.removeProject(required(again.engine.state().projects[0]).id);
  await again.engine.saved();
  const last = await device(storage);
  expect(await last.move(data)).toMatchObject({ added: 0, projects: 0, leftOut: [{ title: "Trip", why: "deleted" }], folders: [{ name: "Sea", why: "deleted" }] });
  expect(last.titles()).toEqual([]);
});

test("a chat whose date was not stored is not counted as here, and the next try stores it", async () => {
  const storage = memoryStorage();
  let refuses = false;
  const first = await device({ ...storage, write: async (record) => { if (refuses && record.id === record.chat) throw new ChatError("invalidRequest", "No."); await storage.write(record); } });
  const grown = { chats: [plainChat("a", "Trip", { history: history(where, answer("Paris"), follow("Thanks")) }, { updated_at: 1_780_000_000 })] };
  await first.move({ chats: [chat(where, answer("Paris"))] });
  refuses = true;
  const moved = await first.move(grown);
  expect([moved.added, moved.leftOut.length + Number(!moved.whole) > 0]).toEqual([0, true]);
  first.engine.dispose();
  const again = await device(storage);
  expect(await again.move(grown)).toMatchObject({ added: 1, same: 0, leftOut: [], whole: true });
  again.engine.dispose();
  expect((await device(storage)).chats().map((one) => one.updatedAt)).toContain(1_780_000_000_000);
});

test("two folders of one name are two projects, each with its own files, and a file that only has the same size is another one", async () => {
  const folder = (id: string, file: string) => ({ id, name: "Work", data: { files: [{ id: file, type: "file", name: "x.txt" }] }, created_at: 1 });
  const data = (porto: string): OldData => ({
    chats: [plainChat("a", "Trip", { history: history(where) }, { folder_id: "f1" }), plainChat("b", "Other", { history: history(where) }, { folder_id: "f2" })],
    files: [text("x1", "x.txt", "Paris"), text("x2", "x.txt", porto)], more: { "folders.json": [folder("f1", "x1"), folder("f2", "x2")] },
  });
  const { again } = await after(data("Porto"));
  const { projects } = await again.engine.wholeProjects();
  const of = (title: string) => projects.find(({ id }) => id === again.chats().find((one) => one.title === title)?.project)?.files.map((file) => file.text);
  expect([projects.length, of("Trip"), of("Other")]).toEqual([2, ["Paris"], ["Porto"]]);
  expect(toJson([], projects, { instructions: "" }, 1)).not.toContain('"imported"');
  expect((await again.move(data("Porto"))).folders).toEqual([]);
  expect((await again.move(data("Faro!"))).projects).toBe(1);
});

test("a project whose upload broke off at any write is finished by the next try, without a second copy of a file", async () => {
  const data: OldData = { chats: [], files: [text("x1", "x.txt", "Paris"), text("x2", "y.txt", "Porto")], more: { "folders.json": [{ id: "f", name: "Work", created_at: 1, data: { files: [{ id: "x1", type: "file" }, { id: "x2", type: "file" }] } }] } };
  for (let writes = 0; writes < 8; writes++) {
    const storage = memoryStorage();
    const blobs: string[] = [];
    let left = writes;
    const once = () => { if (left-- <= 0) throw new ChatError("network", "Gone."); };
    const stored = (isBroken: boolean): ChatStorage => ({ ...storage,
      write: async (record) => { if (isBroken) once(); await storage.write(record); },
      writeBlob: async (...blob) => { if (isBroken) once(); await storage.writeBlob(...blob); blobs.push(blob[1]); } });
    const first = await device(stored(true));
    await first.move(data).catch(() => undefined);
    first.engine.dispose();
    const second = await device(stored(false));
    await second.move(data);
    expect([writes, blobs.length, second.engine.state().projects.map(({ name, files }) => [name, files.length])]).toEqual([writes, 2, [["Work", 2]]]);
    second.engine.dispose();
  }
});

test("a file that is not what its list says is refused whole, and a chat with a damaged message is named", async () => {
  const chats = [chat(where, answer("Paris"))];
  const sum = { size: 1, sha256: "00" };
  const broken: Record<string, OldData> = {
    "a row of the list is no chat": { chats, manifest: { chats: [null] } },
    "a chat listed twice": { chats, unread: [{ id: "a", failed: true }] },
    "no account": { chats, manifest: { account: {} } },
    "a part that does not exist": { chats, unread: [{ id: "b", part: 9 }] },
    "another sum": { chats, manifest: { entries: { "chats/a.json": sum } } },
    "a list of another sum": { chats, more: { "memories.json": [] }, manifest: { entries: { "chats/a.json": sum, "memories.json": sum } } },
  };
  for (const [name, data] of Object.entries(broken)) expect([name, await readPackage(data).then(() => "read", ({ trouble }) => trouble)]).toEqual([name, "damaged"]);
  const spoiled = (change: (row: Record<string, unknown>) => void) => { const one = JSON.parse(JSON.stringify(chats[0])) as typeof chats[0]; change(((one.row.chat as Record<string, unknown>).history as { messages: Record<string, unknown> }).messages); return { chats: [one, plainChat("b", "Well", { history: history(where) })] }; };
  const named = await readPackage(spoiled((messages) => { messages.m2 = null; }));
  expect([named.chats.map(({ id }) => id), named.unread]).toEqual([["b"], [{ id: "a", title: "Trip", why: "damaged" }]]);
  // Bytes that are no UTF-8, with the right sum.
  const bytes = new TextEncoder().encode(JSON.stringify(chats[0]));
  bytes[bytes.indexOf(0x50, 20)] = 0xff;
  const sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((one) => one.toString(16).padStart(2, "0")).join("");
  const manifest = { format: "redpill-chats", version: 1, account: { id: "u" }, part: 1, parts: 1, chats: [{ id: "a", part: 1 }], entries: { "chats/a.json": { size: bytes.length, sha256 } } };
  const file = zipOf({ "chats/a.json": bytes, "redpill-chats.json": new TextEncoder().encode(JSON.stringify(manifest)) });
  expect((await readPackage({ chats }, {}, () => file)).damaged).toEqual(["chats/a.json"]);
});

test("what is too large is known before anything is written, and the title is not said to be a message", async () => {
  const storage = memoryStorage();
  const written: string[] = [];
  const first = await device({ ...storage, write: async (record) => { written.push(record.chat); await storage.write(record); }, writeBlob: async (...blob) => { written.push(blob[0]); await storage.writeBlob(...blob); } });
  const long = { chats: [plainChat("a", "x".repeat(1_050_000), { history: history(where, answer("Paris")) })] };
  const old = await readPackage(long);
  expect([old.chats.length, old.unread.map(({ id, why }) => [id, why]), old.unread[0]?.title?.length]).toEqual([0, [["a", "tooLarge"]], 200]);
  const full = await device({ ...storage, write: async (record) => { written.push(record.chat); }, heads: async () => Array.from({ length: 20_000 }, (_, n) => ({ chat: String(n), id: String(n), revision: 1, waits: true as const, data: "" })) });
  await expect(full.move({ chats: [chat(where)] })).rejects.toThrow("too many");
  expect(written).toEqual([]);
  first.engine.dispose();
});

const good = plainChat("b", "Good", { history: history(where) });

test("deep chains in reverse order and flat lists have no depth cutoff, cycles are named", async () => {
  const chain = Array.from({ length: 1500 }, (_, n) => said("m" + n, n ? "m" + (n - 1) : null, n % 2 ? "assistant" : "user", "t" + n));
  const deep = plainChat("a", "Trip", { history: { ...history(...[...chain].reverse()), currentId: "m1499" } });
  const flat = plainChat("c", "Flat", { messages: chain.slice(0, 600).map(([, m]) => ({ ...m, parentId: undefined })) });
  const cycle = plainChat("d", "Cycle", { history: history(said("m1", "m2", "user", "Loop"), answer("Again")) });
  const old = await readPackage({ chats: [deep, flat, cycle, good] });
  expect(old.chats.map((one) => shownIn(one).length)).toEqual([1500, 600, 1]);
  expect(old.unread).toEqual([{ title: "Cycle", id: "d", why: "damaged" }]);
});

test("folder ancestry and oversized project names affect only those projects", async () => {
  const folders = Array.from({ length: 513 }, (_, n) => ({ id: String(n), name: "Folder " + n, parent_id: n ? String(n - 1) : null }));
  const huge = { id: "f", name: "Sea", data: { files: [{ name: "x".repeat(1050000), content: "text" }] } };
  const old = await readPackage({ chats: [good], more: { "folders.json": [huge, ...folders] } });
  expect(old.chats.map((one) => one.title)).toEqual(["Good"]);
  expect(old.projects).toHaveLength(513);
  expect(old.lost.map((one) => one.title)).toEqual(["Sea"]);
});

test("repeated picture references stay bounded, the next chat still fits", async () => {
  const repeated = chat(where, answer("See", { files: Array.from({ length: 100 }, () => at("A")) }));
  const old = await readPackage({ chats: [repeated, good], bytes: { A } }, { budget: 12000 });
  expect(old.chats.map((one) => one.title)).toEqual(["Good"]);
  expect(old.unread).toEqual([{ id: "a", title: "Trip", why: "memory" }]);
});

test("ten pictures free their original bytes and leave room for later text", async () => {
  const chunk = new Uint8Array(100012);
  new DataView(chunk.buffer).setUint32(0, 100000);
  chunk.set([73, 68, 65, 84], 4);
  const png = Uint8Array.from([...required(A).slice(0, 33), ...chunk, ...required(A).slice(-12)]);
  const ids = Array.from({ length: 10 }, (_, i) => "p" + i);
  const bytes = Object.fromEntries(ids.map((id) => [id, png]));
  const chats = ids.map((id) => plainChat(id, id, { history: history(said("m1", null, "user", "Look", { files: [at(id)] })) }));
  const shared = plainChat("shared", "Shared", { history: history(said("m1", null, "user", "Look", { files: [at("p0")] })) });
  const tight = await readPackage({ chats: [...chats, good], bytes }, { budget: 1100000 });
  expect(tight.chats.map(({ id }) => id)).toEqual([...ids.slice(0, 8), "b"]);
  expect(tight.unread.map(({ why }) => why)).toEqual(["memory", "memory"]);
  const all = await readPackage({ chats: [...chats, shared], bytes }, { budget: 1600000 });
  expect(all.chats.flatMap(({ messages }) => messages.flatMap(attachmentsOf))).toHaveLength(11);
  const alone = await readPackage({ chats: [shared], bytes: { p0: png } });
  expect((await all.read("shared")).imported).toEqual((await alone.read("shared")).imported);
});

test("fifteen references to a 200 KB PDF only charge its bytes once", async () => {
  const files = [{ id: "p", filename: "big.pdf", meta: { content_type: "application/pdf" }, text: "t" }];
  const many = Array.from({ length: 30 }, (_, n) => said("m" + n, n ? "m" + (n - 1) : null, n % 2 ? "assistant" : "user", "t" + n,
    n % 2 ? {} : { files: [{ type: "file", id: "p" }] }));
  const old = await readPackage({ chats: [chat(...many), good], files, bytes: { p: new Uint8Array(200000) } }, { budget: 1e6 });
  expect(old.chats.map((one) => one.title)).toEqual(["Trip", "Good"]);
});

test("answers stay in the order they had, also when the device lists them otherwise, and the version that was open last shows", async () => {
  const twins = history(where, said("m2", "m1", "assistant", "Two", { timestamp: 5 }), said("m3", "m1", "assistant", "Three", { timestamp: 5 }));
  required((twins.messages as Record<string, Record<string, unknown>>).m1).childrenIds = ["m3", "m2"];
  const { storage } = await after({ chats: [plainChat("a", "Trip", { history: { ...twins, currentId: "m3" } })] });
  for (const turned of [false, true]) {
    const again = await device({ ...storage, records: async (...asked) => { const all = await storage.records(...asked); return turned ? Object.assign([...all].reverse(), all.partial && { partial: all.partial }) : all; } });
    const now = await again.open("Trip");
    expect([versionsOf(now, required(now.messages.find((message) => textOf(message) === "Two"))).map(textOf), shownIn(now)]).toEqual([["Three", "Two"], ["Where?", "Three"]]);
  }
  const shorter = openedChat("a", "Trip", history(where, answer("Paris")), { history: history(where, answer("Lisbon"), follow("Thanks"), said("m4", "m3", "assistant", "Welcome")) });
  expect(shownIn((await after({ chats: [shorter] })).chat)).toEqual(["Where?", "Paris"]);
  const unsure = plainChat("a", "Trip", { history: { ...twins, currentId: "gone" } });
  expect((await readPackage({ chats: [unsure] })).lost).toEqual([{ title: "Trip", losses: { shown: 1 } }]);
});

test("an indentation at the beginning stays, and ratings and pages in a tool are named with their chat", async () => {
  const tool = '<details type="tool_calls" done="true" id="c" name="map" arguments="{}" result="&quot;ok&quot;" files="" embeds="[&quot;&lt;p&gt;&quot;]">\n<summary>Tool Executed</summary>\n</details>';
  const old = await readPackage({
    chats: [chat(where, answer("    indented\nnot")), plainChat("b", "Map", { history: history(where, answer(tool)) })],
    more: { "feedback.json": [{ id: "r", data: { rating: 1 }, meta: { chat_id: "a", message_id: "m2" } }] },
  });
  expect(textOf(required((await old.read("a")).messages[1]))).toBe("    indented\nnot");
  expect(old.lost).toEqual([{ title: "Trip", losses: { ratings: 1 } }, { title: "Map", losses: { results: 1 } }]);
});


test("each damaged entry is named and each remaining chat can be saved, extra chats refuse the package", async () => {
  const data = { chats: [chat(where), plainChat("b", "Good", { history: history(where) })], bytes: { d: A } };
  await expect(readPackage({ ...data, manifest: { chats: [{ id: "b", part: 1 }] } })).rejects.toThrow("damaged");
  const mixed = { ...data, corrupt: ["chats/a.json", "files/d"], unread: [{ id: "missing", part: 1 }] };
  const old = await readPackage(mixed);
  expect([...old.damaged].sort()).toEqual(["chats/a.json", "chats/missing.json", "files/d"]);
  expect(old.unread.map((one) => one.id)).toEqual(["a", "missing"]);
  const pictured = chat(said("m1", null, "user", "Photo", { files: [at("d")] }));
  const missing = await readPackage({ chats: [pictured], bytes: { d: A }, corrupt: ["files/d"] });
  expect([missing.damaged, missing.lost]).toEqual([["files/d · Trip"], [{ title: "Trip", losses: { pictures: 1 } }]]);
  const { again } = await after({ ...mixed, chats: [required(data.chats[0]), plainChat("b", "Trip", { history: history(where) })] });
  expect(again.titles()).toEqual(["Trip"]);
  for (const message of [{}, { role: "user", content: "Hey", files: [null] }]) {
    const broken = plainChat("a", "Bad", { history: { messages: { m: message } } });
    expect((await readPackage({ chats: [broken] })).unread).toEqual([{ id: "a", title: "Bad", why: "damaged" }]);
  }
});

test("embedded Paris and Porto, identical follow-ups, and adjacent text on copy", async () => {
  const doc = (content: string) => answer("Document", { files: [{ id: "doc", file: { data: { content } } }] });
  const both = openedChat("a", "Trip", history(where, doc("Paris")), { history: history(where, doc("Porto")) });
  const read = await readPackage({ chats: [both] });
  expect(read.chats[0]?.messages.flatMap(attachmentsOf).map((file) => file.type === "file" && file.text)).toEqual(["Paris", "Porto"]);
  const path = (place: string) => history(where, answer(place), follow("Tell me more"), said("m4", "m3", "assistant", place + " details"));
  expect(linesOf((await after({ chats: [openedChat("a", "Trip", path("Paris"), { history: path("Lisbon") })] })).chat)).toEqual([
    "Where? > Paris > Tell me more > Paris details", "Where? > Lisbon > Tell me more > Lisbon details",
  ]);
  const pieces = answer("", { content: [{ text: "pay 10" }, { text: "0 left" }] });
  expect(textOf(required((await after({ chats: [chat(where, pieces)] })).chat.messages[1]))).toBe("pay 10\n\n0 left");
});

test("Later and First keep their own sibling order when another file shows both", async () => {
  const later = said("m3", "m1", "assistant", "Later");
  const { again } = await after({ chats: [chat(where, later)] }, { chats: [chat(where, answer("First"), later)] });
  await again.engine.readAll();
  expect(again.chats().map(linesOf)).toEqual([["Where? > Later"], ["Where? > First", "Where? > Later"]]);
});

test("versioned source digest ignores pins and use dates, includes original file bytes and title", async () => {
  const source = chat(where, answer("Paris", { files: [at("p")] }));
  const digest = async (bytes: Uint8Array, extra = {}) => (await readPackage({ chats: [{ ...source, row: { ...source.row, ...extra } }], bytes: { p: bytes } })).chats[0]?.imported?.digest;
  const first = await digest(A);
  expect(await digest(A, { pinned: true, updated_at: 1 })).toBe(first);
  expect(await digest(B)).not.toBe(first);
  expect(await digest(A, { title: "New" })).not.toBe(first);
  expect(first).toBe("1:c5b522ffa917e19c562146f5250258bcd4f2438e97e620cd4867e18e1402b337");
});

test("a recovered question supplies the missing parent, and a marked prefix under another parent remains separate", async () => {
  const question = { messages: { m1: { ...where[1], childrenIds: ["m2"] } } };
  const reply = { messages: { m2: { content: "Paris" } }, currentId: "m2" };
  const recovered = openedChat("a", "Trip", reply, { history: question });
  expect(shownIn((await after({ chats: [recovered] })).chat)).toEqual(["Where?", "Paris"]);
  const other = history(said("m1", null, "user", "Which city?"), answer("Paris"));
  const split = openedChat("a", "Trip", history(where, answer("Par", { done: false })), { history: other });
  expect(linesOf((await after({ chats: [split] })).chat)).toEqual(["Where? > Par", "Which city? > Paris"]);
});

test("mixed account rows refuse the file, a damaged folder list only leaves the chat unfiled", async () => {
  const trip = plainChat("a", "Trip", { history: history(where) }, { folder_id: "f" });
  const other = plainChat("b", "Other", { history: history(where) }, { user_id: "other" });
  await expect(readPackage({ chats: [trip, other] })).rejects.toThrow("damaged");
  const read = await readPackage({ chats: [trip], more: { "folders.json": [{ name: "Broken" }] } });
  expect([read.damaged, read.chats.length, read.lost]).toEqual([["folders.json"], 1, [{ title: "Trip", losses: { unfiled: 1 } }]]);
});

for (const [name, extra] of [["empty sealed reply", { content: "" }], ["one-sided error", { error: { content: "late" } }]] as const) {
  test(name + " does not duplicate the reply and follow-up", async () => {
    const branch = (fields = {}) => history(where, answer("Paris", fields), follow("Thanks"));
    const both = openedChat("a", "Trip", branch(extra), { history: branch() });
    const old = await readPackage({ chats: [both] });
    const trip = await old.read("a");
    expect([linesOf(trip), shownIn(trip)]).toEqual([["Where? > Paris > Thanks"], ["Where?", "Paris", "Thanks"]]);
    if ("error" in extra) expect(trip.messages[1]).toMatchObject({ status: "error", error: { message: "late" } });
  });
}

test("empty values fill from the populated reply without doubling its follow-up", async () => {
  const branch = (extra: Record<string, unknown>) => history(where, answer("Paris", extra), follow("Thanks"));
  const empty = { content: "   ", error: false, model: "", files: [], sources: [], citations: [], embeds: [], code_executions: [] };
  const full = { error: { content: "late" }, files: [at("A")], sources: [{ document: ["d"] }], citations: [{ document: ["d"] }], embeds: ["html"], code_executions: [{ result: 1 }] };
  for (const content of ["   ", [], null]) {
    const both = openedChat("a", "Trip", branch({ ...empty, content }), { history: branch(full) });
    const trip = await (await readPackage({ chats: [both], bytes: { A } })).read("a");
    expect(linesOf(trip)).toEqual(["Where? > Paris > Thanks"]);
    expect(trip.messages[1]).toMatchObject({ status: "error", model: "old/model", error: { message: "late" } });
    expect(trip.messages.flatMap(attachmentsOf)).toHaveLength(1);
  }
});

test("a blank third copy adds no path beside two real answers", async () => {
  const branch = (text: string) => history(where, answer(text), follow("Thanks"));
  const three = openedChat("a", "Trip", branch("Paris"), { history: branch("Lisbon"), messages: [where[1], answer("")[1], follow("Thanks")[1]] });
  expect(linesOf(await (await readPackage({ chats: [three] })).read("a"))).toEqual(["Where? > Paris > Thanks", "Where? > Lisbon > Thanks"]);
});

test("a follow-up found only in the flat list follows the sole answer in the history", async () => {
  const both = plainChat("a", "Trip", { history: history(where, answer("Paris")), messages: [where[1], { ...follow("New")[1], parentId: undefined }] });
  expect(linesOf(await (await readPackage({ chats: [both] })).read("a"))).toEqual(["Where? > Paris > New"]);
});

test("a flat list missing the middle answer defers to the explicit history parent", async () => {
  const both = plainChat("a", "Trip", { history: history(where, answer("Paris"), follow("Thanks")), messages: [where[1], { ...follow("Thanks")[1], parentId: undefined }] });
  expect(linesOf(await (await readPackage({ chats: [both] })).read("a"))).toEqual(["Where? > Paris > Thanks"]);
});

test("an ambiguous parent is reported without guessing which answer the question follows", async () => {
  const both = openedChat("a", "Trip", history(where, answer("Paris")), { history: history(where, answer("Lisbon")), messages: [follow("Which part of Lisbon?")[1]] });
  const old = await readPackage({ chats: [both] });
  expect(old.lost.map((one) => one.title)).toEqual(["Trip"]);
  expect(linesOf(await old.read("a"))).toContain("Which part of Lisbon?");
});

test("a missing parent keeps the detached branch and names the affected chat", async () => {
  const broken = chat(where, answer("Paris"), said("m3", "gone", "user", "And then?"), said("m4", "m3", "assistant", "Lyon"));
  const old = await readPackage({ chats: [broken] });
  expect(linesOf(await old.read("a"))).toContain("And then? > Lyon");
  expect(old.lost.map((one) => one.title)).toEqual(["Trip"]);
});

test("an empty reply with an embed, code result and source retains its place and losses", async () => {
  const reply = answer("", { embeds: ["<p>map</p>"], code_executions: [{ result: 1 }], sources: [{ source: { name: "x", url: "https://x.y" }, document: ["d"] }] });
  const old = await readPackage({ chats: [chat(where, reply, follow("Thanks"))] });
  expect(shownIn(await old.read("a"))).toEqual(["Where?", "", "Thanks"]);
  expect(old.lost).toEqual([{ title: "Trip", losses: { results: 1, passages: 1 } }]);
});

test("a follow-up with no way to choose between two answers stays visible and is named", async () => {
  const blank = openedChat("a", "Trip", history(where, answer("Paris")), {
    history: history(where, answer("Lisbon")), messages: [where[1], answer("")[1], follow("Only here")[1]],
  });
  const absent = plainChat("a", "Trip", {
    history: history(where, answer("Paris"), said("m4", "m1", "assistant", "Lisbon")),
    messages: [where[1], { ...follow("Only here")[1], parentId: undefined }],
  });
  for (const source of [blank, absent]) {
    const old = await readPackage({ chats: [source] });
    expect(linesOf(await old.read("a")).sort()).toEqual(["Only here", "Where? > Lisbon", "Where? > Paris"]);
    expect(old.lost).toEqual([{ title: "Trip", losses: { parent: 1 } }]);
  }
});

test("a binned twin does not hide a complete restored chat in the list", async () => {
  const data = { chats: [chat(where, answer("Paris"))] };
  const storage = memoryStorage();
  const first = await device(storage);
  await first.move(data);
  const copy = await restored(first, memoryStorage());
  await first.engine.bin(required(first.chats()[0]).id);
  await first.engine.saved();
  const two = await restored(copy, storage);
  expect(await two.move(data)).toMatchObject({ added: 0, same: 1, leftOut: [] });
});

test("erasing the first version keeps its place beside the second after reopening", async () => {
  const first = answer("Paris");
  const second = said("m4", "m1", "assistant", "Lisbon");
  const { storage, again, chat: now } = await after({ chats: [chat(where, first, follow("More?"), second)] });
  again.engine.select(now.id);
  await again.engine.erase(required(now.messages.find((message) => textOf(message) === "Paris")).id, false);
  await again.engine.saved();
  const reopened = await (await device(storage)).open();
  const lisbon = required(reopened.messages.find((message) => textOf(message) === "Lisbon"));
  expect(versionsOf(reopened, lisbon).map((message) => message.erased ? "deleted" : textOf(message))).toEqual(["deleted", "Lisbon"]);
});
