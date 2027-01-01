import { expect, test } from "nsh/test";
import { openZip } from "../documents/zip";
import { fromBase64 } from "../service/bytes";
import { type OldChat, type OldOptions, readOldPackage } from "./import-redpill";
import { history, type OldData, oldRow, openedChat, packageOf, plainChat, said } from "./old-chats-fixture";
import { activePath, textOf, versionsOf } from "./tree";
import type { Conversation, Message } from "./types";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const options: OldOptions = { now: 1_800_000_000_000, missing: (name) => `[${name ?? "image"}]`, lostBefore: "[lost]" };
async function read(data: OldData, more: Partial<OldOptions> = {}) {
  const file = await packageOf(data);
  const old = await readOldPackage(() => openZip(file, 1e8), { ...options, ...more });
  if (!old || old === "newer") throw new Error(String(old));
  return { ...old, chat: async (id = String(data.chats[0]!.row.id)) => await old.read(id) as OldChat & { messages: (Message & { origin: unknown })[] } };
}
const path = (chat: Conversation) => activePath(chat).map(textOf);
const two = [said("m1", null, "user", "Hi"), said("m2", "m1", "assistant", "Hello")] as const;

test("a plain chat comes with its versions, the one shown last, names, dates, pin and archive", async () => {
  const messages = history(...two, said("m3", "m1", "assistant", "Hey", { model: "old/other", modelName: "Other" }), said("m4", "m2", "user", "How are you?"), said("m5", "m4", "assistant", "Well", { done: false }));
  const old = await read({ chats: [plainChat("c1", "Greeting", { history: messages }, { pinned: true, archived: true })] });
  const chat = await old.chat();
  expect([chat.title, chat.pinned, chat.archived, chat.createdAt, chat.updatedAt, chat.imported]).toEqual(["Greeting", true, true, 1_770_000_000_000, 1_770_000_100_000, { from: "RedPill", id: "c1", at: options.now }]);
  expect([path(chat), versionsOf(chat, activePath(chat)[1]!).map(textOf)]).toEqual([["Hi", "Hello", "How are you?", "Well"], ["Hello", "Hey"]]);
  expect([chat.names, chat.messages[0]!.createdAt, chat.messages.map((message) => message.role === "assistant" && message.status)]).toEqual([{ "old/model": "Old: Model", "old/other": "Other" }, 1_770_000_001_000, [false, "done", "done", false, "interrupted"]]);
  expect([old.chats.map(({ id, messages }) => [id, messages.length]), old.unread, old.losses, old.account]).toEqual([[["c1", 0]], [], {}, { id: "user_1", email: "a@example.com" }]);
});

test("both copies of a row are one chat: what the server left in either, whole, in part or otherwise worded", async () => {
  const ten = Array.from({ length: 10 }, (_, at) => said(`m${at}`, at ? `m${at - 1}` : null, at % 2 ? "assistant" : "user", `text ${at}`));
  // A chat that was never sealed went on with a key: the sealed copy has the new reply alone, and no more of it than its text.
  const grown = openedChat("a", "New Chat", { messages: { m9: { content: "text 9, and more" } }, currentId: "m9" }, { title: "Trip", history: history(...ten) }, "New Chat");
  // A sealed chat was written to without its key.
  const stray = openedChat("b", "Home", history(...ten.slice(0, 3)), { history: { messages: { m3: { parentId: "m2", model: "old/model" } }, currentId: "m3" } }, "New Chat");
  // The same, with a whole later copy of another text for one message.
  const other = openedChat("c", "Work", history(...two), { history: history(two[0], said("m2", "m1", "assistant", "Good morning"), said("m3", "m2", "user", "Later")) });
  const old = await read({ chats: [grown, stray, other] });
  const [a, b, c] = await Promise.all(["a", "b", "c"].map(old.chat));
  expect([a!.title, path(a!)]).toEqual(["Trip", [...ten.slice(0, 9).map(([, { content }]) => content as string), "text 9, and more"]]);
  expect([b!.title, path(b!)]).toEqual(["Home", ["text 0", "text 1", "text 2"]]);
  expect([c!.title, path(c!).at(-1), versionsOf(c!, c!.messages.find(({ id }) => id === "m2")!).map(textOf).sort()]).toEqual(["Work", "Later", ["Good morning", "Hello"]]);
});

test("a reply that is all the old server left of a chat is kept, under a line that says so", async () => {
  const old = await read({ chats: [openedChat("a", "Work", { messages: { m9: { content: "The last reply" } }, currentId: "m9" })] });
  const chat = await old.chat();
  expect([path(chat), chat.messages.map(({ role }) => role)]).toEqual([["[lost]", "The last reply"], ["user", "assistant"]]);
});

test("every chat of the account is accounted for: locked, failed, damaged, in another part, or half open", async () => {
  const sealed = JSON.stringify({ iv: "AAAA", data: "AAAA" });
  const locked = { row: { ...oldRow("locked", "", { title: undefined, history: undefined }), encrypted_data: sealed }, opened: [] };
  const half = { row: { ...oldRow("half", "Half", { history: history(...two) }), encrypted_data: sealed }, opened: [] };
  const old = await read({ chats: [plainChat("ok", "Ok", { history: history(...two) }), locked, half, plainChat("empty", "Empty", {})], unread: [{ id: "failed", failed: true }, { id: "there", part: 2 }, { id: "nowhere", part: 1 }] });
  expect([old.chats.map(({ id }) => id), old.unread, old.losses]).toEqual([["ok", "half"], [
    { id: "locked", why: "locked" }, { id: "empty", why: "damaged" }, { id: "failed", why: "failed" }, { id: "there", why: "elsewhere" }, { id: "nowhere", why: "damaged" },
  ], { sealed: 1 }]);
});

test("thoughts, tools, code and sources leave the text and become parts of their own", async () => {
  const content = [
    `<details type="reasoning" done="true" duration="3">\n<summary>Thought for 3 seconds</summary>\n&gt; First &lt;b&gt;\n&gt; then\n</details>`,
    `<details type="tool_calls" done="true" id="call_1" name="get_weather" arguments="&quot;{\\&quot;city\\&quot;: \\&quot;Lisbon\\&quot;}&quot;" result="&quot;{\\&quot;sky\\&quot;: \\&quot;clear\\&quot;}&quot;" files="[{&quot;type&quot;: &quot;image&quot;, &quot;url&quot;: &quot;data:image/png;base64,${PNG}&quot;}]" embeds="&quot;&quot;">\n<summary>Tool Executed</summary>\n</details>`,
    "It is clear[1][2].",
    `<details type="code_interpreter" done="true" output="{&quot;stdout&quot;: &quot;2\\n&quot;, &quot;stderr&quot;: &quot;&quot;, &quot;result&quot;: null}">\n<summary>Analyzed</summary>\n\`\`\`python\nprint(1 + 1)\n\`\`\`\n</details>`,
    `![A map](/api/v1/files/map/content) Done.`,
  ].join("\n");
  const sources = [
    { source: { name: "weather Lisbon" }, document: ["a", "b"], metadata: [{ source: "https://example.com/w", title: "Weather" }, { source: "report.pdf", name: "report.pdf" }], distances: [0.5, 0.4] },
    { source: { name: "weather Lisbon" }, document: ["c", "d"], metadata: [{ source: "https://example.com/w" }, { source: "https://example.com/x" }] },
  ];
  const old = await read({ chats: [plainChat("c", "Weather", { history: history(two[0], said("m2", "m1", "assistant", content, { sources, statusHistory: [{ action: "web_search", queries: ["weather Lisbon"] }] })) })], files: [{ id: "map", filename: "map.png", meta: {} }], bytes: { map: fromBase64(PNG) } });
  const [, reply] = (await old.chat()).messages;
  const picture = { type: "image", dataUrl: `data:image/png;base64,${PNG}` };
  expect(reply!.parts).toMatchObject([
    { type: "search", query: "weather Lisbon", sources: [{ n: 1, url: "https://example.com/w", title: "Weather" }, { n: 3, url: "https://example.com/x", title: "weather Lisbon" }] },
    { type: "reasoning", text: "First <b>\nthen", ms: 3000 },
    { type: "tool", callId: "call_1", name: "get_weather", input: { city: "Lisbon" }, state: "output-available", output: { text: '{\n  "sky": "clear"\n}' } },
    { ...picture, name: "image" }, { type: "text", text: "It is clear[1][2]." },
    { type: "text", text: "```python\nprint(1 + 1)\n```\n\n```\n2\n\n```" }, { ...picture, name: "A map" }, { type: "text", text: "Done." },
  ]);
  expect(old.losses).toEqual({ passages: 1 });
});

test("pictures and documents come along, and what cannot is named and leaves its place", async () => {
  const files = [
    { type: "image", url: `data:image/png;base64,${PNG}` }, { type: "image", url: "data:image/svg+xml;base64,PHN2Zz4=", name: "a.svg" }, { type: "image", url: "/api/v1/files/gone/content" },
    { type: "file", id: "pdf", name: "a.pdf", url: "/api/v1/files/pdf", file: { meta: { content_type: "application/pdf" } } }, { type: "file", id: "sound", name: "a.mp3" }, { type: "file", id: "note", name: "a.txt" },
  ];
  const data = { chats: [plainChat("c", "Files", { history: history(said("m1", null, "user", "Look", { files }), said("m2", "m1", "assistant", "Yes")), files: [files[3]!, { id: "other", name: "b.pdf" }] })],
    files: [{ id: "pdf", filename: "a.pdf", meta: { content_type: "application/pdf", size: 5000 }, text: "The text" }, { id: "sound", filename: "a.mp3", meta: { content_type: "audio/mpeg" } }, { id: "note", filename: "a.txt", meta: { content_type: "text/plain", size: 4 }, text: "Note" }] };
  const old = await read(data);
  const [asked] = (await old.chat()).messages;
  expect(asked!.parts).toMatchObject([
    { type: "image" }, { type: "text", text: "[a.svg]" }, { type: "text", text: "[image]" }, { type: "file", name: "a.pdf", mediaType: "application/pdf", size: 5000, text: "The text" }, { type: "text", text: "[a.mp3]" }, { type: "file", name: "a.txt", text: "Note" }, { type: "text", text: "Look" },
  ]);
  expect(old.losses).toEqual({ pictures: 2, originals: 1, files: 2 });
  // Where the device can draw it, it is a picture.
  const drawn = await read(data, { shrink: async () => fromBase64(PNG) });
  expect([(await drawn.chat()).messages[0]!.parts[1]!.type, drawn.losses]).toEqual(["image", { pictures: 1, smaller: 1, originals: 1, files: 2 }]);
});

test("what else the account had is offered or named", async () => {
  const chat = { history: history(two[0], said("m2", "m1", "assistant", "Hello", { annotation: { rating: 1 }, followUps: ["More?"], merged: { status: true, content: "Both" } })), system: "Be a pirate.", params: { system: "Be a pirate.", temperature: 0.2 } };
  const old = await read({
    chats: [plainChat("c", "New Chat", chat, { folder_id: "child", share_id: "s", meta: { tags: ["sea", "none"] } })], files: [{ id: "f", filename: "tides.pdf", meta: { content_type: "application/pdf" }, text: "High at six" }],
    more: {
      "folders.json": [{ id: "top", name: "Sea", parent_id: null, data: null, meta: null, created_at: 1_770_000_000 }, { id: "child", name: "Tides", parent_id: "top", created_at: 1_770_000_000, meta: { background_image_url: "data:x" }, data: { system_prompt: "Metric.", files: [{ id: "f", type: "file", name: "tides.pdf" }] } }],
      "memories.json": [{ id: "a", content: "Lives in Lisbon.", created_at: 1_770_000_000 }, { id: "b", content: "x".repeat(301) }], "settings.json": { ui: { system: "Be brief." } }, "notes.json": [{}], "knowledge.json": [{}, {}], "prompts.json": [{}],
    },
  });
  const read_ = await old.chat();
  expect([read_.title, read_.project, versionsOf(read_, read_.messages[1]!).map(textOf)]).toEqual(["Hi", "child", ["Hello", "Both"]]);
  expect(old.projects).toMatchObject([{ id: "top", name: "Sea", files: [] }, { id: "child", name: "Sea / Tides", instructions: "Metric.", files: [{ name: "tides.pdf", text: "High at six", textSize: 11 }] }]);
  expect([old.instructions, old.memories.map(({ text }) => text)]).toEqual(["Be brief.", ["Lives in Lisbon."]]);
  expect(old.losses).toEqual({ tags: 1, prompts: 1, parameters: 1, ratings: 1, details: 1, links: 1, folders: 1, originals: 1, memories: 1, notes: 1, knowledge: 2, saved: 1 });
});

test("damaged trees end, and a system message gives its place to what follows", async () => {
  const circle = { messages: { a: said("a1", "b", "user", "A")[1], b: said("b2", "a", "assistant", "B")[1] }, currentId: "b" };
  const system = { messages: { s: { id: "s", role: "system", parentId: null, childrenIds: ["u"], content: "Rules" }, u: { id: "u", role: "user", content: "Hi", childrenIds: ["r"] }, r: { id: "r", role: "assistant", content: "Yes", error: { content: "Too long" } } }, currentId: "gone" };
  const line = { history: undefined, messages: [{ role: "user", content: "One" }, { role: "assistant", content: "Two" }] };
  const old = await read({ chats: [plainChat("a", "A", { history: circle }), plainChat("b", "B", { history: system }), plainChat("c", "C", line)] });
  const [a, b, c] = await Promise.all(["a", "b", "c"].map(old.chat));
  expect([path(a!).length, path(b!), path(c!), old.losses]).toEqual([2, ["Hi", "Yes"], ["One", "Two"], { system: 1 }]);
  expect(b!.messages[1]).toMatchObject({ status: "error", error: { kind: "service", message: "Too long" } });
});

test("a package is known by its manifest, one of a later form says so, and a changed entry is not believed", async () => {
  const chats = [plainChat("c", "C", { history: history(...two) })];
  const open = async (data: OldData, change: (file: Uint8Array) => Uint8Array = (file) => file) => { const file = change(await packageOf(data)); return readOldPackage(() => openZip(file, 1e8), options); };
  expect([await open({ chats, manifest: { version: 2 } }), await open({ chats, manifest: { format: "other" } })]).toEqual(["newer", undefined]);
  const old = await open({ chats, manifest: { entries: { "chats/c.json": { size: 1, sha256: "00" } } } });
  expect(old).toMatchObject({ chats: [], unread: [{ id: "c", why: "damaged" }] });
});
