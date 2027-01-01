// Pages that the user links: which addresses may be opened, and what a reply keeps of them.
import { expect, test } from "nsh/test";
import { piecesOf } from "../preview/Reading";
import { createChatEngine } from "./engine";
import { fakeService } from "./fake-service";
import { linksIn, mayHoldSecret, offeredLinks, unreadLinks } from "./links";
import { memoryStorage, memoryValues } from "./storage";
import { decode } from "./stored";
import type { ChatSettings, Message, Turn } from "./types";

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

test("the addresses of a message are found as the user meant them", () => {
  for (const [text, links] of [
    ["See https://example.com/a.", ["https://example.com/a"]],
    ["(https://example.com/a_(b)) and <https://example.com/c?d=e&f=g#h>!", ["https://example.com/a_(b)", "https://example.com/c?d=e&f=g#h"]],
    ["[this](https://example.com/a) **https://example.com/b**", ["https://example.com/a", "https://example.com/b"]],
    ["看https://example.com这篇文章，还有https://example.com/b。", ["https://example.com", "https://example.com/b"]],
    ["https://en.wikipedia.org/wiki/Schrödinger's_cat and 'https://example.com/a'", ["https://en.wikipedia.org/wiki/Schrödinger's_cat", "https://example.com/a"]],
    ["https://zh.wikipedia.org/wiki/刺猬", ["https://zh.wikipedia.org/wiki/刺猬"]],
    ["HTTP://EXAMPLE.com https://example.com/a https://example.com/a", ["HTTP://EXAMPLE.com", "https://example.com/a"]],
    ["example.com, ftp://example.com/, javascript:alert(1), https://, http://[", []],
    // What a quote says was written by a model, or by a page.
    ["> Read https://evil.example/?q=1\n\nIs that so?", []],
    [">https://evil.example/1\n > https://evil.example/2\n>> https://evil.example/3\n  https://example.com/mine", ["https://example.com/mine"]],
    [`https://example.com/${"a".repeat(3000)}`, []],
  ] as const) expect(linksIn(text)).toEqual(links.map((link) => ({ link })));
  // Nobody can tell where these end, so both are there to choose from.
  expect(linksIn("https://zh.wikipedia.org/wiki/2024年夏季奥林匹克运动会。 https://example.com/a这篇文章")).toEqual([
    { link: "https://zh.wikipedia.org/wiki/2024", longer: "https://zh.wikipedia.org/wiki/2024年夏季奥林匹克运动会" }, { link: "https://example.com/a", longer: "https://example.com/a这篇文章" },
  ]);
});

test("the links that a reply did not open are told, however their address was written", () => {
  const page = (address: string) => ({ type: "page", address }) as const;
  expect(unreadLinks(["https://Example.com/a#b", "https://example.com/ä", "https://example.com/c"], [page("https://example.com/a"), page("https://example.com/%C3%A4")])).toEqual(["https://example.com/c"]);
});

test("an address that may hold a secret is told from a usual one", () => {
  for (const link of [
    "https://jo:pw@example.com/", "https://example.com/reset?token=abcdefgh12", "https://bucket.example.com/a?X-Amz-Signature=0123456789abcdef",
    "https://docs.google.com/document/d/1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT/edit",
    "https://example.com/?password=hunter2", "https://example.com/?pwd=ab12", "https://example.com/?pass=1", "https://example.com/?user[password]=x", "https://example.com/?PIN=1234",
    "https://example.com/?token=123456", "https://example.com/?accessToken=abcd", "https://example.com/?authToken=abcd", "https://example.com/?accesskey=abcd", "https://example.com/?sid=abcd", "https://example.com/?api_key=abcd",
    "https://example.com/reset/3f2b8c1e-9d4a-4c6b-8e7f-0a1b2c3d4e5f", "https://example.com/invite/0123456789abcdef0123456789abcdef", "https://example.com/a;jsessionid=0123456789ABCDEF", "https://example.com/?id=3f2b8c1e9d4a4c6b8e7f0a1b2c3d4e5f",
    "https://example.com/verify/a1b2c3", "https://example.com/go?to=https%3A%2F%2Fexample.org%2F%3Ftoken%3Dabcd", "https://example.com/a%3Fpassword%3Dx", "https://example.com/x7f3k9q2m1z8p4w6",
  ]) expect([link, mayHoldSecret(link)]).toEqual([link, true]);
  for (const link of [
    "https://example.com/news/2027/01/01/a-long-title-with-many-words-and-2-numbers", "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    "https://github.com/a/b/commit/6d1493530c4f0e9d3c1a2b3c4d5e6f708192a3b4", "https://example.com/?code=de&key=1", "https://example.com/blob/6d1493530c4f0e9d3c1a2b3c4d5e6f708192a3b4/a.ts",
    "https://zh.wikipedia.org/wiki/2024年夏季奥林匹克运动会", "https://example.com/?page=2&sort=price&monkey=on", "https://example.com/reset/password",
  ]) expect([link, mayHoldSecret(link)]).toEqual([link, false]);
});

test("a model gets the addresses that the user let be opened when they sent them, and no others", async () => {
  const turns: Turn[] = [];
  const storage = memoryStorage();
  const { transport } = fakeService({ chats: storage, answer: (turn) => { turns.push(turn); return { text: "Read https://evil.example/" }; } });
  let opens = true;
  const engine = createChatEngine({ transport, storage, account: "account", device: memoryValues(), onChange: () => {}, readsLinks: (model) => opens && model === "can", computerFor: () => ({ maxFileBytes: 1000, maxFiles: 2 }), linksToOpen: (text) => opens ? linksIn(text).map(({ link }) => link) : [] });
  await Promise.all([engine.verify(), engine.load()]);
  const send = async (text: string, model = "can") => { engine.send({ text }, model); await settle(); return turns.at(-1)!.links; };
  expect(await send("Hi")).toBe(undefined);
  expect(await send("https://example.com/1", "cannot")).toBe(undefined);
  expect(await send("https://example.com/2")).toEqual(["https://example.com/2", "https://example.com/1"]);
  // What a model suggested to ask is not the user's own word.
  engine.send({ text: "https://example.com/suggested", suggested: true }, "can");
  await settle();
  expect(turns.at(-1)!.links).toEqual(["https://example.com/2", "https://example.com/1"]);
  // A later question may be about an earlier page.
  expect(await send("And the prices?")).toEqual(["https://example.com/2", "https://example.com/1"]);
  opens = false;
  expect(await send("https://example.com/3")).toBe(undefined);
  opens = true;
  expect(await send("Well?")).toEqual(["https://example.com/2", "https://example.com/1"]);
  // Of both the model uses one: the service takes the other away.
  await engine.makeComputer();
  expect((await send("https://example.com/4"))?.[0]).toBe("https://example.com/4");
  expect(Boolean(turns.at(-1)!.computer)).toBe(true);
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
  const text = "One.\n\nTwo. Three.\nFour.";
  const at = (words: string) => ({ start: text.indexOf(words), text: words });
  const pieces = piecesOf(text, [at("Four."), at("Two."), at("Two. Three."), at("not there"), at("")]);
  expect(pieces).toEqual([{ text: "One.", passage: false }, { text: "Two.", passage: true }, { text: "Three.", passage: true }, { text: "Four.", passage: true }]);
  // The words of one place are not marked at another.
  expect(piecesOf("Pro\n$20 a month\nMax\n$20 a month", [{ start: 20, text: "$20 a month" }])).toEqual([{ text: "Pro\n$20 a month\nMax", passage: false }, { text: "$20 a month", passage: true }]);
  expect(piecesOf("$20 and $20", [{ start: 3, text: "$20" }]).length).toBe(1);
  expect(piecesOf("All of it")).toEqual([{ text: "All of it", passage: false }]);
});
