import { expect, test } from "nsh/test";
import { zip } from "../documents/zip-fixture";
import { readExportFile } from "../import-file";
import { deleteDate } from "./auto-delete";
import { createChatEngine } from "./engine";
import { readExport } from "./import";
import { type ChatStorage, memoryStorage, memoryValues } from "./storage";
import { activePath, textOf, versionsOf } from "./tree";
import { CHANNEL_CHECKS, ChatError, type ChatTransport } from "./types";

const DAY = 24 * 60 * 60 * 1000;
let made = 0;
const options = { newId: () => `id-${++made}`, now: 50 * DAY, missing: (name?: string) => `[${name ?? "image"}]` };

type Extra = Record<string, unknown>;
const node = (id: string, parent: string | null, role: string, content: Extra, extra: Extra = {}) =>
  [id, { id, parent, message: { author: { role }, create_time: 100 + id.charCodeAt(0), content, recipient: "all", metadata: {}, ...extra } }] as const;
const text = (...parts: unknown[]) => ({ content_type: "text", parts });

const tides = {
  conversation_id: "c1", title: "Tides", create_time: 100.5, update_time: 200, current_node: "g",
  mapping: Object.fromEntries([
    ["root", { id: "root", parent: null, message: null }],
    node("a", "root", "system", text("Hidden.")),
    node("b", "a", "user", { content_type: "multimodal_text", parts: [{ content_type: "image_asset_pointer" }, "When is high tide?"] }),
    // The first answer thinks, uses a tool and writes twice.
    node("c", "b", "assistant", { content_type: "thoughts", thoughts: [{ summary: "Tides", content: "Look it up." }] }),
    node("d", "c", "assistant", { content_type: "code", text: "search()" }, { recipient: "web" }),
    node("e", "d", "assistant", text("At noon\ue200cite\ue202turn0\ue201."), { metadata: { model_slug: "gpt-5", content_references: [{ matched_text: "\ue200cite\ue202turn0\ue201", alt: "([a](https://a.example))" }] } }),
    node("f", "e", "assistant", text("And at midnight.")),
    // Another version of the answer, shown last.
    node("g", "b", "assistant", text("At one.")),
  ]),
};

test("ChatGPT: what was shown becomes messages, with every version and the one shown last", () => {
  const { source, chats, files, unreadable } = readExport([tides, { title: "broken" }], options)!;
  expect([source, chats.length, files, unreadable]).toEqual(["ChatGPT", 1, 1, 1]);
  const [chat] = chats;
  expect([chat!.title, chat!.createdAt, chat!.updatedAt, chat!.imported]).toEqual(["Tides", 100_500, 200_000, { from: "ChatGPT", id: "c1", at: options.now }]);
  expect(activePath(chat!).map(textOf)).toEqual(["[image]\n\nWhen is high tide?", "At one."]);
  const [first] = versionsOf(chat!, activePath(chat!)[1]!);
  expect(first).toMatchObject({ role: "assistant", status: "done", parts: [
    { type: "reasoning", text: "Look it up." }, { type: "text", text: "At noon([a](https://a.example)).\n\nAnd at midnight." },
  ] });
});

test("Claude: text of attached documents comes along, and messages without a parent are one line", () => {
  const { chats: [chat], files, documents } = readExport([{
    uuid: "k1", name: "", created_at: "2025-01-02T03:04:05Z", updated_at: "2025-01-03T00:00:00Z", chat_messages: [
      { uuid: "1", sender: "human", text: "Read this", content: [{ type: "text", text: "Read this" }], attachments: [{ file_name: "a.md", extracted_content: "# A" }], files: [{ file_name: "b.png" }] },
      { uuid: "2", sender: "assistant", text: "Read.", content: [{ type: "tool_use", name: "artifacts", input: { command: "create" } }, { type: "text", text: "Read." }] },
      { uuid: "3", sender: "human", text: "Thanks", content: [] },
    ],
  }], options)!;
  expect([files, documents, chat!.title]).toEqual([1, 1, "[b.png]"]);
  expect(chat!.messages.map(textOf)).toEqual(["[b.png]\n\nRead this", "Read.", "Thanks"]);
  expect(chat!.messages[0]!.parts[0]).toMatchObject({ type: "file", name: "a.md", text: "# A" });
  expect(chat!.messages.map(({ parentId }) => parentId)).toEqual([null, chat!.messages[0]!.id, chat!.messages[1]!.id]);
});

test("a damaged export ends: messages in a circle, a missing parent, a chat without words", () => {
  const { chats } = readExport([
    { conversation_id: "x", mapping: Object.fromEntries([node("a", "b", "user", text("A")), node("b", "a", "user", text("B"))]) },
    { conversation_id: "y", mapping: Object.fromEntries([node("a", "gone", "user", text("Still here"))]) },
    { conversation_id: "z", mapping: {} },
  ], options)!;
  expect(chats.map(({ title }) => title)).toEqual(["Still here"]);
});

test("the file may be the zip with numbered parts or the JSON itself, and anything else is told apart", async () => {
  const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
  const file = zip({ "chat.html": "<p>", "conversations-001.json": JSON.stringify([{ ...tides, conversation_id: "c2" }]), "conversations-000.json": JSON.stringify([tides]) });
  const read = await readExportFile(file, options);
  expect(typeof read === "string" ? read : read.chats.map(({ imported }) => imported!.id)).toEqual(["c1", "c2"]);
  expect(await readExportFile(encode([tides]), options)).toMatchObject({ source: "ChatGPT" });
  for (const other of [encode({ version: 1 }), encode([]), zip({ "a.txt": "a" }), new TextEncoder().encode("PK but no zip")]) expect(await readExportFile(other, options)).toBe("unknown");
});

async function started(storage: ChatStorage) {
  const transport = {
    verify: async (_signal, report) => report({ at: 0, checks: CHANNEL_CHECKS.map((id) => ({ id, passed: true })), facts: [], evidence: {} }),
    listModels: async () => [], features: async () => ({}), transcribe: async () => ({ text: "" }), cancel: async () => {}, check: async () => ({ state: "verified" }),
    start: async () => ({ startedAt: 0, created: true }), follow: async function* () {},
  } satisfies ChatTransport;
  const engine = createChatEngine({ transport, storage, account: "account", device: memoryValues(), onChange: () => {}, now: () => options.now });
  await Promise.all([engine.verify(), engine.load()]);
  return engine;
}

test("imported chats are stored and opened like others, and a failure keeps those before it", async () => {
  const stored = memoryStorage();
  const [one, two] = readExport([tides, { ...tides, conversation_id: "c2" }], options)!.chats;
  const engine = await started({ ...stored, write: async (record) => {
    if (record.chat === two!.id && record.id === two!.id) throw new ChatError("network", "Gone.");
    return stored.write(record);
  } });
  const counts: number[] = [];
  expect(await engine.importChats([one!, two!], new AbortController().signal, (count) => counts.push(count))).toBe(1);
  expect(counts).toEqual([1]);
  expect((await stored.heads()).map(({ chat }) => chat)).toEqual([one!.id]);
  expect((await stored.records(two!.id)).length).toBe(0);
  engine.dispose();

  const again = await started(stored);
  await again.readAll();
  const shown = again.state().conversations.find(({ id }) => id === one!.id)!;
  expect(shown.imported).toEqual(one!.imported);
  expect(activePath(shown).map(textOf)).toEqual(["[image]\n\nWhen is high tide?", "At one."]);
  again.dispose();
});

test("automatic deletion counts from the import, or from a later message", () => {
  const imported = { from: "Claude" as const, id: "k", at: 50 * DAY };
  expect(deleteDate({ updatedAt: 1 * DAY, imported }, 30, 50 * DAY)).toBe(80 * DAY);
  expect(deleteDate({ updatedAt: 60 * DAY, imported }, 30, 60 * DAY)).toBe(90 * DAY);
});
