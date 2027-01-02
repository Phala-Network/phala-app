import { expect, test } from "nsh/test";
import { openZip } from "../documents/zip";
import { fromBase64 } from "../service/bytes";
import { type OldChats, type OldOptions, readOldPackage } from "./import-redpill";
import { linesOf, OPTIONS, readPackage } from "./old-chats-device";
import { history, type OldData, required, oldRow, openedChat, packageOf, plainChat, said } from "./old-chats-fixture";
import { activePath, textOf, versionsOf } from "./tree";
import type { Conversation } from "./types";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const options = OPTIONS;
async function read(data: OldData, more: Partial<OldOptions> = {}) {
  const old = await readPackage(data, more);
  return { ...old, chat: (id = String(required(data.chats[0]).row.id)) => old.read(id) };
}
/** All that is lost, of chats and folders too. */
const allLost = ({ losses, lost }: OldChats) => [losses, ...lost.map((one) => one.losses)].reduce<Record<string, number>>((all, one) => {
  for (const [loss, count] of Object.entries(one)) all[loss] = (all[loss] ?? 0) + count;
  return all;
}, {});
const path = (chat: Conversation) => activePath(chat).map(textOf);
const two = [said("m1", null, "user", "Hi"), said("m2", "m1", "assistant", "Hello")] as const;

test("a plain chat comes with its versions, the one shown last, names, dates, pin and archive", async () => {
  const messages = history(...two, said("m3", "m1", "assistant", "Hey", { model: "old/other", modelName: "Other" }), said("m4", "m2", "user", "How are you?"), said("m5", "m4", "assistant", "Well", { done: false }));
  const old = await read({ chats: [plainChat("c1", "Greeting", { history: messages }, { pinned: true, archived: true })] });
  const chat = await old.chat();
  expect([chat.title, chat.pinned, chat.archived, chat.createdAt, chat.updatedAt, chat.imported]).toMatchObject(["Greeting", true, true, 1_770_000_000_000, 1_770_000_100_000, { from: "RedPill", account: "user_1", id: "c1", at: options.now }]);
  expect([path(chat), versionsOf(chat, required(activePath(chat)[1])).map(textOf)]).toEqual([["Hi", "Hello", "How are you?", "Well"], ["Hello", "Hey"]]);
  expect([chat.names, chat.messages[0]?.createdAt, chat.messages.map((message) => message.role === "assistant" && message.status)]).toEqual([{ "old/model": "Old: Model", "old/other": "Other" }, 1_770_000_001_000, [false, "done", "done", false, "interrupted"]]);
  expect([old.chats.map(({ id, messages }) => [id, messages.length]), old.unread, allLost(old), old.account]).toEqual([[["c1", 5]], [], {}, { id: "user_1", email: "a@example.com" }]);
});

test("both copies of a row are one chat: what the server left in either, whole, in part or otherwise worded", async () => {
  const ten = Array.from({ length: 10 }, (_, at) => said(`m${at}`, at ? `m${at - 1}` : null, at % 2 ? "assistant" : "user", `text ${at}`, at === 9 ? { done: false } : {}));
  // A chat that was never sealed went on with a key: the sealed copy has the new reply alone, and no more of it than its text.
  const grown = openedChat("a", "New Chat", { messages: { m9: { content: "text 9, and more" } }, currentId: "m9" }, { title: "Trip", history: history(...ten) }, "New Chat");
  // A sealed chat was written to without its key.
  const stray = openedChat("b", "Home", history(...ten.slice(0, 3)), { history: { messages: { m3: { parentId: "m2", model: "old/model" } }, currentId: "m3" } }, "New Chat");
  // The same, with a whole later copy of another text for one message.
  const other = openedChat("c", "Work", history(...two), { history: history(two[0], said("m2", "m1", "assistant", "Good morning"), said("m3", "m2", "user", "Later")) });
  const old = await read({ chats: [grown, stray, other] });
  const [a, b, c] = await Promise.all([old.chat("a"), old.chat("b"), old.chat("c")]);
  expect([a.title, path(a)]).toEqual(["Trip", [...ten.slice(0, 9).map(([, { content }]) => content as string), "text 9, and more"]]);
  expect([b.title, path(b)]).toEqual(["Home", ["text 0", "text 1", "text 2"]]);
  expect([c.title, linesOf(c), versionsOf(c, required(c.messages[1])).map(textOf).sort()]).toEqual(["Work", ["Hi > Hello", "Hi > Good morning > Later"], ["Good morning", "Hello"]]);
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
  const old = await read({ chats: [plainChat("ok", "Ok", { history: history(...two) }), locked, half, plainChat("empty", "Empty", {})], unread: [{ id: "failed", failed: true }, { id: "there", part: 2 }], manifest: { parts: 2 } });
  expect([old.chats.map(({ id }) => id), old.unread, allLost(old)]).toEqual([["ok", "half"], [
    { id: "locked", title: undefined, why: "locked" }, { id: "empty", title: "Empty", why: "damaged" }, { id: "failed", why: "failed" }, { id: "there", why: "elsewhere" },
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
  expect(reply?.parts).toMatchObject([
    { type: "search", query: "weather Lisbon", sources: [{ n: 1, url: "https://example.com/w", title: "Weather" }, { n: 3, url: "https://example.com/x", title: "weather Lisbon" }] },
    { type: "reasoning", text: "First <b>\nthen", ms: 3000 },
    { type: "tool", callId: "call_1", name: "get_weather", input: { city: "Lisbon" }, state: "output-available", output: { text: '{\n  "sky": "clear"\n}' } },
    { ...picture, name: "image" }, { type: "text", text: "It is clear[1][2].\n" },
    { type: "text", text: "```python\nprint(1 + 1)\n```\n\n```\n2\n\n```" }, { ...picture, name: "A map" }, { type: "text", text: " Done." },
  ]);
  expect(allLost(old)).toEqual({ passages: 1 });
});

test("pictures and documents come along, and what cannot is named and leaves its place", async () => {
  const files = [
    { type: "image", url: `data:image/png;base64,${PNG}` }, { type: "image", url: "data:image/svg+xml;base64,PHN2Zz4=", name: "a.svg" }, { type: "image", url: "/api/v1/files/gone/content" },
    { type: "file", id: "pdf", name: "a.pdf", url: "/api/v1/files/pdf", file: { meta: { content_type: "application/pdf" } } }, { type: "file", id: "sound", name: "a.mp3" }, { type: "file", id: "note", name: "a.txt" },
  ];
  const data = { chats: [plainChat("c", "Files", { history: history(said("m1", null, "user", "Look", { files }), said("m2", "m1", "assistant", "Yes")), files: [required(files[3]), { id: "other", name: "b.pdf" }] })],
    files: [{ id: "pdf", filename: "a.pdf", meta: { content_type: "application/pdf", size: 5000 }, text: "The text" }, { id: "sound", filename: "a.mp3", meta: { content_type: "audio/mpeg" } }, { id: "note", filename: "a.txt", meta: { content_type: "text/plain", size: 4 }, text: "Note" }] };
  const old = await read(data);
  const [asked] = (await old.chat()).messages;
  expect(asked?.parts).toMatchObject([
    { type: "image" }, { type: "text", text: "[a.svg]" }, { type: "text", text: "[image]" }, { type: "file", name: "a.pdf", mediaType: "application/pdf", size: 5000, text: "The text" }, { type: "text", text: "[a.mp3]" }, { type: "file", name: "a.txt", text: "Note" }, { type: "text", text: "Look" },
  ]);
  expect(allLost(old)).toEqual({ pictures: 2, originals: 1, files: 2 });
  // Where the device can draw it, it is a picture.
  const drawn = await read(data, { shrink: async () => fromBase64(PNG) });
  expect([(await drawn.chat()).messages[0]?.parts[1]?.type, allLost(drawn)]).toEqual(["image", { pictures: 1, smaller: 1, originals: 1, files: 2 }]);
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
  expect([read_.title, read_.project, versionsOf(read_, required(read_.messages[1])).map(textOf)]).toEqual(["Hi", "child", ["Hello", "Both"]]);
  expect(old.projects).toMatchObject([{ id: "top", name: "Sea", files: [] }, { id: "child", name: "Sea / Tides", instructions: "Metric.", files: [{ name: "tides.pdf", text: "High at six", textSize: 11 }] }]);
  expect([old.instructions, old.memories.map(({ text }) => text)]).toEqual(["Be brief.", ["Lives in Lisbon."]]);
  expect(allLost(old)).toEqual({ tags: 1, prompts: 1, parameters: 1, ratings: 1, details: 1, links: 1, folders: 1, originals: 1, memories: 1, notes: 1, knowledge: 2, saved: 1 });
});

test("what stands beside the text of a message is named when it stays behind, and so is a folder that is not in the package", async () => {
  const asked = said("m1", null, "user", "", { content: [{ type: "text", text: "Hear" }, { type: "input_audio", input_audio: { data: "x" } }] });
  const old = await read({ chats: [plainChat("c", "C", { history: history(asked, said("m2", "m1", "assistant", "Yes", { code_executions: [{ id: "x", result: { output: "1" } }] }), said("m3", "m2", "assistant", "See", { embeds: ["<p>"] })) }, { folder_id: "gone" })] });
  expect([allLost(old), (await old.chat()).messages[0]?.parts.length, (await old.chat()).project]).toEqual([{ files: 1, results: 2, unfiled: 1 }, 2, undefined]);
});

test("damaged trees end, and a system message gives its place to what follows", async () => {
  const circle = { messages: { a: said("a1", "b", "user", "A")[1], b: said("b2", "a", "assistant", "B")[1] }, currentId: "b" };
  const system = { messages: { s: { id: "s", role: "system", parentId: null, childrenIds: ["u"], content: "Rules" }, u: { id: "u", role: "user", content: "Hi", childrenIds: ["r"] }, r: { id: "r", role: "assistant", content: "Yes", error: { content: "Too long" } } }, currentId: "gone" };
  const line = { history: undefined, messages: [{ role: "user", content: "One" }, { role: "assistant", content: "Two" }] };
  const old = await read({ chats: [plainChat("a", "A", { history: circle }), plainChat("b", "B", { history: system }), plainChat("c", "C", line)] });
  const [b, c] = await Promise.all([old.chat("b"), old.chat("c")]);
  expect([old.unread[0]?.why, path(b), path(c), allLost(old)]).toEqual(["damaged", ["Hi", "Yes"], ["One", "Two"], { system: 1 }]);
  expect(b.messages[1]).toMatchObject({ status: "error", error: { kind: "service", message: "Too long" } });
});

test("a package is known by its manifest, one of a later form says so", async () => {
  const chats = [plainChat("c", "C", { history: history(...two) })];
  const open = async (data: OldData, change: (file: Uint8Array) => Uint8Array = (file) => file) => { const file = change(await packageOf(data)); return readOldPackage(openZip(file, 1e8), options); };
  expect([await open({ chats, manifest: { version: 2 } }), await open({ chats, manifest: { format: "other" } })]).toEqual(["newer", undefined]);
});

test("another word in one of the two copies is another message, not the same one grown", async () => {
  const pair = (role: "user" | "assistant", plain: string, sealed: string) =>
    openedChat("a", "A", history(said("m0", null, "user", "Well?"), said("m1", "m0", role, sealed)), { history: history(said("m0", null, "user", "Well?"), said("m1", "m0", role, plain)) });
  const texts = async (...given: Parameters<typeof pair>) => (await (await read({ chats: [pair(...given)] })).chat()).messages.slice(1).map(textOf).sort();
  expect(await texts("user", "approve", "do not approve")).toEqual(["approve", "do not approve"]);
  expect(await texts("user", "Pay 10", "Pay 100")).toEqual(["Pay 10", "Pay 100"]);
  expect(await texts("assistant", "approve", "do not approve")).toEqual(["approve", "do not approve"]);
  expect(await texts("assistant", "It is", "It is clear")).toEqual(["It is", "It is clear"]);
});

test("what a message was made from changes with each thing in it, and not with the device", async () => {
  const files = [{ type: "image", id: "map" }, { type: "file", id: "doc", name: "a.txt" }];
  const print = async ({ content = "Look", text = "Note", picture = PNG } = {}, more: Partial<OldOptions> = {}) => {
    const old = await read({
      chats: [plainChat("c", "C", { history: history(said("m1", null, "user", content, { files })) })],
      files: [{ id: "doc", filename: "a.txt", meta: { content_type: "text/plain" }, text }], bytes: picture ? { map: fromBase64(picture) } : {},
    }, more);
    return (await old.chat()).imported?.digest;
  };
  const first = await print();
  expect(await print({}, { missing: () => "[fehlt]", lostBefore: "-" })).toBe(first);
  const others = await Promise.all([print({ content: "Look!" }), print({ text: "Other" }), print({ picture: `${PNG.slice(0, -4)}AAAA` }), print({ picture: "" })]);
  expect(new Set([first, ...others]).size).toBe(5);
});
