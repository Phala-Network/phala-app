import { expect, test } from "nsh/test";
import { zip } from "../documents/zip-fixture";
import { withoutMetadata } from "../image-metadata";
import { readExportFile } from "../import-file";
import { fromBase64, toBase64 } from "../service/bytes";
import { deleteDate } from "./auto-delete";
import { createChatEngine } from "./engine";
import { idleService } from "./fake-service";
import { toJson } from "./history";
import { type ImportedChats, originOf, readExport } from "./import";
import { applyEvent, beginRun, proofOf, receiptsToCheck } from "./reply";
import { type ChatStorage, memoryStorage, memoryValues } from "./storage";
import { activePath, textOf, versionsOf } from "./tree";
import { ChatError, type Conversation, type RunEvent, type WholeProject } from "./types";
import { offered } from "./trial";

// Each of them still works for when it is offered again.
for (const way of Object.keys(offered) as (keyof typeof offered)[]) offered[way] = true;

/** 8 x 4 pixels, and when it was made. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAEAQMAAACJA+yzAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGUExURf8AAP///0EdNBEAAAABYktHRAH/Ai3eAAAAB3RJTUUH6gweCy0rjv4TpwAAAAtJREFUCNdjYIAAAAAIAAEvIN0xAAAAAElFTkSuQmCC";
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
  const transport = idleService();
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
  expect(await engine.importChats([one!, two!], [], new AbortController().signal, (count) => counts.push(count))).toEqual({ imported: 1, refused: [], whole: false });
  expect(counts).toEqual([1]);
  expect((await stored.heads()).map(({ chat }) => chat)).toEqual([one!.id]);
  expect((await stored.records([two!.id])).length).toBe(0);
  engine.dispose();

  const again = await started(stored);
  await again.readAll();
  const shown = again.state().conversations.find(({ id }) => id === one!.id)!;
  expect(shown.imported).toEqual(one!.imported);
  expect(activePath(shown).map(textOf)).toEqual(["[image]\n\nWhen is high tide?", "At one."]);
  again.dispose();
});

test("a chat that is too large is named, and the others are stored", async () => {
  const stored = memoryStorage();
  const { chats } = readExport(["a", "b", "c", "d", "e"].map((id) => ({ ...tides, conversation_id: id, title: id })), options)!;
  const engine = await started({ ...stored, write: async (record) => {
    if (record.chat === chats[1]!.id) throw new ChatError("tooLarge", "Too large.");
    return stored.write(record);
  } });
  expect(await engine.importChats(chats, [], new AbortController().signal, () => {})).toEqual({ imported: 4, refused: [{ title: "b", kind: "tooLarge" }], whole: true });
  expect((await stored.heads()).length).toBe(4);
  engine.dispose();
});

test("a message whose time the file does not say is marked, here and in our own export", async () => {
  const { messages } = readExport([{ uuid: "k", name: "", created_at: "2025-01-02T03:04:05Z", chat_messages: [
    { uuid: "1", sender: "human", text: "One", created_at: "2025-01-02T03:04:06Z" }, { uuid: "2", sender: "assistant", text: "Two" }, { uuid: "3", sender: "human", text: "Three", created_at: "no date" },
  ] }], options)!.chats[0]!;
  /** By what they say, as those without a time may stand anywhere in the list. */
  const undated = (all: Conversation["messages"]) => Object.fromEntries(all.map((message) => [textOf(message), message.undated]));
  expect(undated(messages)).toEqual({ One: undefined, Two: true, Three: true });
  const gpt = readExport([{ ...tides, mapping: Object.fromEntries([node("b", null, "user", text("When?"), { create_time: null }), node("g", "b", "assistant", text("At one."))]) }], options)!.chats[0]!;
  expect(undated(gpt.messages)).toEqual({ "When?": true, "At one.": undefined });

  const chat: Conversation = { ...gpt, messages: messages.map((message) => textOf(message) === "Three" ? { ...message, undated: undefined, createdAt: -5 } : message) };
  const read = await readExportFile(new TextEncoder().encode(toJson([chat], [], { instructions: "", memories: [] }, 0)), options);
  if (typeof read === "string") throw new Error(read);
  expect(undated(read.chats[0]!.messages)).toEqual({ One: undefined, Two: true, Three: true });
});

test("our own export comes back in another account: versions, images, project and its files", async () => {
  const image = { type: "image", id: "i", name: "a.png", dataUrl: `data:image/png;base64,${PNG}` } as const;
  const broken = { ...image, id: "j", name: "b.png", dataUrl: "data:image/png;base64,AA==" };
  const [plain] = readExport([tides], options)!.chats;
  const chat: Conversation = { ...plain!, imported: undefined, pinned: true, project: "p", messages: plain!.messages.map((message, at) => at ? message : { ...message, parts: [image, broken, ...message.parts] }) };
  const project: WholeProject = { id: "p", name: "Sea", instructions: "Be brief.", createdAt: 1, files: [{ id: "f", name: "a.txt", mediaType: "text/plain", size: 1, textSize: 1, text: "A" }] };
  const file = new TextEncoder().encode(toJson([chat], [project], { instructions: "Be kind.", memories: [{ id: "m", text: "I live in Lisbon.", createdAt: 2, from: "b" }] }, 0));
  const read = await readExportFile(file, options);
  if (typeof read === "string") throw new Error(read);
  expect([read.instructions, read.memories]).toEqual(["Be kind.", [{ id: read.memories[0]!.id, text: "I live in Lisbon.", createdAt: 2 }]]);
  expect([read.source, read.chats.map(originOf), read.unreadable]).toEqual(["Phala", [originOf({ id: chat.id })], 0]);

  const stored = memoryStorage();
  const first = await started(stored);
  expect(await first.importChats(read.chats, read.projects, new AbortController().signal, () => {})).toEqual({ imported: 1, refused: [], whole: true });
  // The rest of a file later on finds the project.
  await first.importChats((await readExportFile(file, options) as ImportedChats).chats, read.projects, new AbortController().signal, () => {});
  first.dispose();

  const again = await started(stored);
  await again.readAll();
  const { projects, conversations } = again.state();
  const shown = conversations.find(({ imported }) => imported)!;
  // To this account the project is new.
  expect([shown.pinned, shown.project === projects[0]!.id, projects.length, projects[0]!.createdAt > 1]).toEqual([true, true, 1, true]);
  expect(activePath(shown).slice(1).map(textOf)).toEqual(activePath(chat).slice(1).map(textOf));
  expect(versionsOf(shown, activePath(shown)[1]!).length).toBe(2);
  expect(shown.messages.flatMap(({ parts }) => parts).filter((part) => part.type === "image")).toMatchObject([{ name: "a.png", dataUrl: `data:image/png;base64,${toBase64(withoutMetadata(fromBase64(PNG))!.bytes)}` }]);
  expect(textOf(activePath(shown)[0]!)).toContain(options.missing("b.png"));
  expect((await again.wholeProjects()).projects[0]).toMatchObject({ name: "Sea", instructions: "Be brief.", files: [{ name: "a.txt", text: "A" }] });
  again.dispose();
});

test("automatic deletion counts from the import, or from a later message", () => {
  const imported = { from: "Claude" as const, id: "k", at: 50 * DAY };
  expect(deleteDate({ updatedAt: 1 * DAY, imported }, 30, 50 * DAY)).toBe(80 * DAY);
  expect(deleteDate({ updatedAt: 60 * DAY, imported }, 30, 60 * DAY)).toBe(90 * DAY);
});

test("a file of ours proves nothing, turns nothing on, and loses the searches it broke", async () => {
  const [plain] = readExport([tides], options)!.chats;
  const search = { type: "search", query: "tides" } as const;
  const source = { n: 1, title: "Tides", url: "https://example.com" };
  const parts = [
    { ...search, sources: [source] }, { ...search, sources: [{ ...source, url: "javascript:alert(1)" }] }, { ...search, sources: "x" }, { ...search, error: "lies" }, { type: "search" },
    { type: "tool", name: "run_command", input: {}, output: { text: 1 } },
    { type: "text", text: "Never." },
  ];
  const receipt = { workload_keyset_digest: "sha256:genuine" };
  const file = JSON.parse(toJson([{ ...plain!, search: true }], [], { instructions: "" }, 0));
  for (const message of file.conversations[0].messages) if (message.role === "assistant") Object.assign(message, {
    parts, imported: undefined, verification: { state: "verified" }, responses: [{ runId: "r", model: "m", receipt }],
  });
  const [chat] = readExport(file, options)!.chats;
  const reply = chat!.messages.find((message) => message.role === "assistant")!;
  expect([chat!.search, reply.parts]).toEqual([undefined, [parts[0], parts[6]]]);
  expect([proofOf(reply)?.state, receiptsToCheck(reply)]).toEqual(["imported", []]);
  expect(JSON.stringify(chat)).not.toContain("genuine");
  // A genuine receipt for what the model adds says nothing about what stood there before.
  const longer = [{ type: "receipt", receipt }, { type: "end", state: "done" }].reduce((all, event, at) => applyEvent(all, { cursor: at + 1, at, event } as RunEvent), beginRun(reply, { id: "next", startedAt: 0 }));
  expect([proofOf(longer)?.state, receiptsToCheck(longer)]).toEqual(["imported", []]);
});

test("a document step opens its restored document after importing a backup", () => {
  const [plain] = readExport([tides], options)?.chats ?? [];
  if (!plain) throw new Error("No chat");
  const document = { role: "document", id: "letter", session: "one", text: "Letter", from: "reply" } as const;
  const step = { type: "tool", name: "document_edit", state: "output-available", input: {}, callId: "step", output: { text: document.id } } as const;
  const messages = plain.messages.map((message) => message.role === "assistant" ? { ...message, parts: [step] } : message);
  const file = toJson([{ ...plain, messages, documents: [document] }], [], { instructions: "" }, 0);
  const restored = readExport(JSON.parse(file), options)?.chats[0];
  const part = restored?.messages.find(({ role }) => role === "assistant")?.parts[0];
  const id = restored?.documents?.[0]?.id;
  expect(Boolean(id && id !== document.id)).toBe(true);
  expect(part?.type === "tool" && part.output?.text).toBe(id);
});
