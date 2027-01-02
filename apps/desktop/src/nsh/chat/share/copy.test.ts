import { expect, test } from "nsh/test";
import type { AssistantMessage, Message } from "../engine/types";
import { type Bytes, fromUtf8, toBase64, toHex, utf8 } from "../service/bytes";
import { NewerCopy, pack, sharedMessages, unpack } from "./copy";
import { linkOf, openCopy, sealCopy, secretOf, shareId } from "./link";

/** As much of a PNG as says its size, 1 × 1. */
const HEAD = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 250]);
const picture = `data:image/png;base64,${toBase64(HEAD)}`;
const reply = (id: string, status: AssistantMessage["status"], text: string): AssistantMessage => ({
  role: "assistant", id, parentId: "q", createdAt: 5, model: "z-ai/secret-id", status, run: { id: "run-id", cursor: 3, at: 4, state: "over" },
  responses: [{ runId: "run-id", model: "m", receipt: { signature: "receipt" } }], verification: { state: "verified" },
  parts: [
    { type: "reasoning", text: "private thoughts", ms: 5 },
    { type: "search", query: "private query", sources: [{ n: 1, url: "https://example.com/a", title: "A page" }] },
    { type: "text", text },
  ],
});
const chat: Message[] = [
  { role: "user", id: "message-id", parentId: null, createdAt: 1, parts: [
    { type: "image", id: "image-id", name: "private-photo.png", dataUrl: picture },
    { type: "file", id: "file-id", name: "salaries.xlsx", mediaType: "text/plain", size: 9, text: "file text" },
    { type: "text", text: "你好" },
  ] },
  reply("done-id", "done", "Hello [1]"),
  { role: "user", id: "erased-id", parentId: "done-id", createdAt: 2, parts: [], erased: true },
  reply("late-id", "streaming", "not finished"),
];
const choice = { pictures: true, files: false, modelName: () => "GLM" };
const whole = (messages = sharedMessages(chat, choice)) => pack({ title: "Title", sharedAt: 1, expiresAt: 2, messages });

test("a copy has what readers see and nothing else of the chat", () => {
  const written = fromUtf8(whole().slice(4, -HEAD.length));
  for (const hidden of ["thoughts", "query", "receipt", "run-id", "secret-id", "-id", "salaries", "file text", "private", "not finished", "verified"]) expect([hidden, written.includes(hidden)]).toEqual([hidden, false]);
  expect(unpack(whole())).toEqual({ title: "Title", sharedAt: 1, expiresAt: 2, messages: [
    { role: "user", text: "你好", attachments: [{ type: "image", dataUrl: picture }, { type: "omitted", kind: "file" }], sources: [] },
    { role: "assistant", model: "GLM", text: "Hello [1]", attachments: [], sources: [{ n: 1, url: "https://example.com/a", title: "A page" }] },
  ] });
  expect(sharedMessages(chat, { ...choice, pictures: false, files: true })[0]!.attachments).toEqual([
    { type: "omitted", kind: "image" }, { type: "file", name: "salaries.xlsx", text: "file text" },
  ]);
});

test("a research start stays out of a shared copy", () => {
  const start: Message = { role: "user", id: "start-id", parentId: "done-id", createdAt: 3, parts: [{ type: "text", text: "Start the research with this plan:\n1. Hidden protocol step" }], research: { steps: ["Hidden protocol step"] } };
  expect(sharedMessages([chat[0]!, chat[1]!, start], choice).map(({ role, text }) => [role, text])).toEqual([["user", "你好"], ["assistant", "Hello [1]"]]);
});

test("a picture that is too large to open is left out, and the next one is not", () => {
  for (const height of [60_000, 0]) {
    const huge = HEAD.slice();
    new DataView(huge.buffer).setUint32(16, 60_000);
    new DataView(huge.buffer).setUint32(20, height);
    const attachments = [`data:image/png;base64,${toBase64(huge)}`, picture].map((dataUrl) => ({ type: "image" as const, dataUrl }));
    const left = [{ type: "omitted", kind: "image" }, { type: "image", dataUrl: picture }];
    expect(unpack(whole([{ role: "user", text: "", attachments, sources: [] }])).messages[0]!.attachments).toEqual(left);
    const message: Message = { role: "user", id: "a", parentId: null, createdAt: 1, parts: attachments.map((part, at) => ({ ...part, id: `${at}`, name: "a.png" })) };
    expect(sharedMessages([message], choice)[0]!.attachments).toEqual(left);
  }
});

test("a copy of another form is refused", () => {
  const good = { version: 1, title: "", sharedAt: 1, expiresAt: 2, messages: [{ role: "user", text: "", attachments: [], sources: [] }] };
  const bytes = (value: unknown, after: number[] = []): Bytes => {
    const json = utf8(JSON.stringify(value));
    const all = new Uint8Array(4 + json.length + after.length);
    new DataView(all.buffer).setUint32(0, json.length);
    all.set(json, 4);
    all.set(after, 4 + json.length);
    return all;
  };
  const having = (change: object) => ({ ...good, messages: [{ ...good.messages[0], ...change }] });
  const image = (mediaType: string, size: number) => having({ attachments: [{ type: "image", mediaType, size }] });
  expect(unpack(bytes(good)).messages.length).toBe(1);
  expect(unpack(bytes(image("image/png", 1), [7])).messages.length).toBe(1);
  const bad: Bytes[] = [
    new Uint8Array(3), new Uint8Array([255, 255, 255, 255]), bytes([]), bytes(good, [1]), bytes({ ...good, title: 1 }), bytes({ ...good, expiresAt: "2" }),
    bytes(having({ role: "system" })), bytes(having({ text: null })), bytes(having({ attachments: [{ type: "page" }] })), bytes(having({ sources: [{ n: 1, url: 2, title: "" }] })),
    bytes(image("image/svg+xml", 1), [7]), bytes(image("image/png", 2), [7]), bytes(image("image/png", -1), [7]),
  ];
  for (const [index, copy] of bad.entries()) expect([index, (() => { try { unpack(copy); return "read"; } catch { return "refused"; } })()]).toEqual([index, "refused"]);
  expect(() => unpack(bytes({ ...good, version: 2 }))).toThrow(NewerCopy);
});

test("only the whole link opens a copy", async () => {
  const secret = Uint8Array.from({ length: 32 }, (_, index) => index);
  const link = linkOf("https://share.example.com", secret);
  expect(link).toBe("https://share.example.com/#1AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8");
  expect(toHex(secretOf(link)!)).toBe(toHex(secret));
  for (const wrong of [link.slice(0, -1), `${link}A`, link.replace("#1", "#2"), link.replace(/8$/, "9"), "https://share.example.com/"]) expect(secretOf(wrong)).toBe(undefined);
  const { id, sealed } = await sealCopy(secret, whole());
  expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(await shareId(secret)).toBe(id);
  expect(unpack(await openCopy(secret, sealed)).title).toBe("Title");
  const opens = (key: Bytes, copy: Bytes) => openCopy(key, copy).then(() => true, () => false);
  const other = Uint8Array.from(secret, (byte) => byte ^ 1);
  const changed = sealed.slice();
  changed[changed.length - 1]! ^= 1;
  expect([await opens(other, sealed), await opens(secret, changed), await opens(secret, new Uint8Array())]).toEqual([false, false, false]);
});
