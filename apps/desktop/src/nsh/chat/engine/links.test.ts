// Pages that the user links: which addresses may be opened, and what a reply keeps of them.
import { expect, test } from "nsh/test";
import { piecesOf } from "../preview/Reading";
import { createChatEngine } from "./engine";
import { fakeService } from "./fake-service";
import { linksIn, mayHoldSecret, offeredLinks } from "./links";
import { memoryStorage, memoryValues } from "./storage";
import { decode } from "./stored";
import type { ChatSettings, Message, Turn } from "./types";

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

test("the addresses of a message are found as the user meant them", () => {
  for (const [text, links] of [
    ["See https://example.com/a.", ["https://example.com/a"]],
    ["(https://example.com/a_(b)) and <https://example.com/c?d=e&f=g#h>!", ["https://example.com/a_(b)", "https://example.com/c?d=e&f=g#h"]],
    ["[this](https://example.com/a) **https://example.com/b**", ["https://example.com/a", "https://example.com/b"]],
    ["看https://example.com/a这篇文章，还有https://example.com/b。", ["https://example.com/a", "https://example.com/b"]],
    ["https://zh.wikipedia.org/wiki/刺猬", ["https://zh.wikipedia.org/wiki/刺猬"]],
    ["HTTP://EXAMPLE.com https://example.com/a https://example.com/a", ["HTTP://EXAMPLE.com", "https://example.com/a"]],
    ["example.com, ftp://example.com/, javascript:alert(1), https://, http://[", []],
    // What a quote says was written by a model, or by a page.
    ["> Read https://evil.example/?q=1\n\nIs that so?", []],
    [`https://example.com/${"a".repeat(3000)}`, []],
  ] as const) expect(linksIn(text)).toEqual(links);
});

test("an address that may hold a secret is told from a usual one", () => {
  for (const link of [
    "https://jo:pw@example.com/", "https://example.com/reset?token=abcdefgh12", "https://bucket.example.com/a?X-Amz-Signature=0123456789abcdef",
    "https://docs.google.com/document/d/1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT/edit",
  ]) expect([link, mayHoldSecret(link)]).toEqual([link, true]);
  for (const link of [
    "https://example.com/news/2027/01/01/a-long-title-with-many-words-and-2-numbers", "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    "https://github.com/a/b/commit/6d1493530c4f0e9d3c1a2b3c4d5e6f708192a3b4", "https://example.com/?code=de&key=1",
  ]) expect([link, mayHoldSecret(link)]).toEqual([link, false]);
});

test("a model gets the addresses that the user let be opened when they sent them, and no others", async () => {
  const turns: Turn[] = [];
  const storage = memoryStorage();
  const { transport } = fakeService({ chats: storage, answer: (turn) => { turns.push(turn); return { text: "Read https://evil.example/" }; } });
  let opens = true;
  const engine = createChatEngine({ transport, storage, account: "account", device: memoryValues(), onChange: () => {}, readsLinks: (model) => opens && model === "can", usesComputer: () => true, linksToOpen: (text) => opens ? linksIn(text) : [] });
  await Promise.all([engine.verify(), engine.load()]);
  const send = async (text: string, model = "can") => { engine.send({ text }, model); await settle(); return turns.at(-1)!.links; };
  expect(await send("Hi")).toBe(undefined);
  expect(await send("https://example.com/1", "cannot")).toBe(undefined);
  expect(await send("https://example.com/2")).toEqual(["https://example.com/2", "https://example.com/1"]);
  // A later question may be about an earlier page.
  expect(await send("And the prices?")).toEqual(["https://example.com/2", "https://example.com/1"]);
  opens = false;
  expect(await send("https://example.com/3")).toBe(undefined);
  opens = true;
  expect(await send("Well?")).toEqual(["https://example.com/2", "https://example.com/1"]);
  engine.setComputer(true);
  expect(await send("https://example.com/4")).toBe(undefined);
  await engine.saved();
  const { selectedId } = engine.state();
  const sent = engine.state().conversations.find(({ id }) => id === selectedId)!.messages.find(({ parts }) => parts.some((part) => part.type === "text" && part.text.endsWith("/2")))!;
  expect(decode<Message>((await storage.record(selectedId, sent.id))!.data)).toMatchObject({ links: ["https://example.com/2"] });
  engine.setLinks(false);
  await engine.saved();
  expect(decode<ChatSettings>((await storage.record("account", "account"))!.data).links).toBe(false);
  engine.dispose();
});

test("five links at most are offered, the newest first, and none of a deleted message", () => {
  const message = (id: number, links: string[], erased?: true): Message => ({ role: "user", id: String(id), parentId: null, createdAt: 0, parts: [], links, erased });
  expect(offeredLinks([message(1, ["a", "b"]), message(2, ["x"], true), message(3, ["c", "a"]), message(4, ["d", "e", "f"])])).toEqual(["d", "e", "f", "c", "a"]);
  expect(offeredLinks([message(1, [])])).toBe(undefined);
});

test("the passages stand apart in the text of a page, and nothing of it is lost", () => {
  const pieces = piecesOf("One.\n\nTwo. Three.\nFour.", ["Four.", "Two.", "Two. Three.", "not there", ""]);
  expect(pieces).toEqual([{ text: "One.", passage: false }, { text: "Two.", passage: true }, { text: "Three.", passage: true }, { text: "Four.", passage: true }]);
  expect(piecesOf("All of it")).toEqual([{ text: "All of it", passage: false }]);
});
