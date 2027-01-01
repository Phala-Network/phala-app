// What version 1 left in people's vaults and files: services/chat/fixtures/README.md, "Frozen".
// A failure here means that a release would not read what its users have. Repair the code, never the file.
import { expect, test } from "nsh/test";
import saved from "../../../../../../services/chat/fixtures/frozen/export-v1.json" with { type: "json" };
import frozen from "../../../../../../services/chat/fixtures/frozen/v1.json" with { type: "json" };
import { fromBase64, fromBase64Url, toBase64 } from "../service/bytes";
import { accessSecret, holdKey, unwrapAccountKey, unwrapChatKey, wrapAccountKey } from "../service/keys";
import { openWithCode, readRecoveryCode } from "../service/recovery";
import type { KeyWrap } from "../service/keys";
import { createChatEngine } from "./engine";
import { idleService } from "./fake-service";
import { readExport } from "./import";
import { type ChatStorage, memoryStorage, memoryValues } from "./storage";
import { activePath, textOf, versionsOf } from "./tree";

const id = (end: string) => `01941a00-0000-7000-8000-${end.padStart(12, "0")}`;
const engineOn = async (storage: ChatStorage) => {
  const engine = createChatEngine({ transport: idleService(), storage, account: frozen.vault, device: memoryValues(), onChange: () => {} });
  await Promise.all([engine.verify(), engine.load()]);
  return engine;
};

test("version 1: the recovery code and the passkey open the account key, and it opens every chat", async () => {
  const raw = fromBase64(frozen.account_key);
  expect(toBase64((await openWithCode(readRecoveryCode(frozen.recovery_code)!, frozen.vault, frozen.wraps as KeyWrap[]))!)).toBe(frozen.account_key);
  const passkey = JSON.parse(frozen.wraps.find(({ kind }) => kind === "passkey")!.wrapped);
  const secret = fromBase64(frozen.passkey_output);
  const info = fromBase64Url(passkey.profile.hkdfInfo);
  expect(toBase64((await unwrapAccountKey({ secret, info }, passkey))!)).toBe(frozen.account_key);
  const key = await holdKey(raw, { vault: frozen.vault, version: frozen.key_version });
  expect((await accessSecret(key)).verifier).toBe(frozen.access_verifier);
  for (const { id, wrapped_key, chat_key } of frozen.chats) expect(toBase64(await unwrapChatKey(key, id, wrapped_key))).toBe(chat_key);
  // What is wrapped now has the same members.
  const now = await wrapAccountKey({ secret, info, removalInfo: "x" }, raw);
  for (const member of Object.keys(now)) if (member !== "removalVerifier") expect(typeof passkey[member]).toBe("string");
});

test("version 1: chats, projects and settings read as they did, and a change loses nothing of them", async () => {
  const storage = memoryStorage();
  for (const { id: chat, records, blobs } of frozen.chats) {
    for (const blob of blobs) await storage.writeBlob(chat, blob.id, blob.content);
    for (const record of records) for (let revision = 1; revision <= record.revision; revision++) await storage.write({ chat, id: record.id, revision, data: JSON.stringify(record.content) });
  }
  const engine = await engineOn(storage);
  await engine.readAll();
  const { conversations, projects, settings, history } = engine.state();
  expect([history.unreadable, history.settingsUnreadable]).toEqual([0, undefined]);
  expect([settings.instructions, settings.remember, settings.memories!.map(({ text }) => text)]).toEqual(["Answer briefly.", true, ["Lives in Lisbon."]]);
  const chat = conversations.find(({ id: here }) => here === id("2"))!;
  expect([chat.title, chat.pinned, chat.createdAt, chat.updatedAt, chat.messages.length, chat.compactions!.length]).toEqual(["A greeting", true, 1767099999960, 1767099999970, 5, 1]);
  const [asked, answered] = activePath(chat);
  expect([textOf(asked!), textOf(answered!), versionsOf(chat, answered!).length]).toEqual(["Hello", "Hello 👋", 3]);
  expect(asked!.parts.map((part) => part.type === "image" ? part.dataUrl : part.type === "file" ? part.text : part.type)).toEqual([frozen.chats[0]!.blobs[0]!.content, "The first pages", "location", "text"]);
  expect(versionsOf(chat, answered!).flatMap(({ parts }) => parts).flatMap((part) => part.type === "search" ? part.sources!.map(({ url }) => url) : part.type === "tool" ? part.name : [])).toEqual(["run_command", "give_file", "give_file", "https://example.com/hello"]);
  expect((await engine.wholeProjects()).projects).toMatchObject([{ id: projects[0]!.id, name: "Sea", instructions: "Metric units.", files: [{ name: "tides.txt", text: "High at six." }] }]);

  engine.rename(chat.id, "Renamed");
  await engine.saved();
  engine.dispose();
  for (const { id: chat, records } of frozen.chats) for (const record of records) {
    const { version, value } = JSON.parse((await storage.record(chat, record.id))!.data);
    expect(version).toBe(1);
    expect(value).toMatchObject(record.id === id("2") ? { ...record.content.value, title: "Renamed" } : record.content.value);
  }
});

test("version 1: an exported file imports whole", async () => {
  const read = readExport(saved, { newId: () => crypto.randomUUID(), now: 1800000000000, missing: () => "missing" })!;
  expect([read.source, read.chats.length, read.projects.length, read.memories.length, read.instructions, read.unreadable, read.files]).toEqual(["Phala", 1, 1, 1, "Answer briefly.", 0, 0]);
  const storage = memoryStorage();
  const engine = await engineOn(storage);
  expect(await engine.importChats(read.chats, read.projects, new AbortController().signal, () => {})).toEqual({ imported: 1, refused: [], whole: true });
  await engine.readAll();
  const chat = engine.state().conversations.find(({ imported }) => imported)!;
  const [asked, answered] = activePath(chat);
  expect([chat.title, chat.pinned, chat.project === engine.state().projects[0]!.id, textOf(asked!), textOf(answered!), versionsOf(chat, answered!).length, chat.messages.length]).toEqual(["A greeting", true, true, "Hello", "Hello 👋", 3, 5]);
  expect(asked!.parts.map(({ type }) => type)).toEqual(["image", "file", "location", "text"]);
  engine.dispose();
});
