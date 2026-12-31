// Web search: what a reply keeps of it, and when a chat asks for it.
import { TextView } from "nsh/base";
import { expect, test } from "nsh/test";
import { createChatEngine } from "./engine";
import { fakeService } from "./fake-service";
import { modelName } from "../models";
import { toMarkdown } from "./history";
import { citeSources } from "./markdown";
import { applyEvent, beginRun, proofOf, receiptsToCheck, weakest } from "./reply";
import { memoryStorage, memoryValues } from "./storage";
import { decode } from "./stored";
import type { AssistantMessage, Conversation, ReplyEvent, Source, Turn } from "./types";

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
const source: Source = { n: 1, url: "https://example.com/a", title: "A" };
const blank: AssistantMessage = {
  role: "assistant", id: "a", parentId: "u", createdAt: 0, model: "m", status: "streaming", parts: [], responses: [],
  run: { id: "", cursor: 0, at: 0, state: "open" },
};
const replyOf = (...events: ReplyEvent[]) =>
  events.map((event, index) => ({ cursor: index + 1, at: index, event })).reduce(applyEvent, beginRun(blank, { id: "r", startedAt: 0 }));

const searched: ReplyEvent[] = [
  { type: "search", query: "tides", usage: { inputTokens: 1, outputTokens: 1 } }, { type: "receipt", receipt: { call: 1 } }, { type: "sources", sources: [source] },
];
const written: ReplyEvent[] = [{ type: "text", text: "High at six[1]." }, { type: "finish", truncated: false }];

test("a reply keeps each query with what came of it, and a receipt for each call of the model", () => {
  const reply = replyOf(...searched, ...written, { type: "receipt", receipt: { call: 2 } }, { type: "end", state: "done" });
  expect(reply.parts).toEqual([{ type: "search", query: "tides", shortened: undefined, sources: [source], error: undefined }, { type: "text", text: "High at six[1]." }]);
  expect(receiptsToCheck(reply)).toEqual([{ call: 1 }, { call: 2 }]);
  expect(weakest(reply.responses, [{ state: "verified" }, { state: "verified" }])).toEqual({ state: "verified" });
});

test("a reply with a call that has no receipt is not proven", () => {
  const reply = replyOf(...searched, ...written, { type: "end", state: "done" });
  expect(weakest(reply.responses, [{ state: "verified" }])).toBe(undefined);
  expect(proofOf(reply)?.state).toBe("unproven");
  // Its receipt may still come.
  expect(proofOf(replyOf(...searched, ...written))).toBe(undefined);
});

test("a snapshot stands for the receipts before it as well", () => {
  const whole = replyOf(...searched, ...written);
  const events = [
    { cursor: 4, at: 3, event: { type: "snapshot" as const, parts: whole.parts, responses: whole.responses } },
    { cursor: 5, at: 4, event: { type: "finish" as const, truncated: false } },
    { cursor: 6, at: 5, event: { type: "receipt" as const, receipt: { call: 2 } } },
  ];
  const earlier = { ...blank, responses: [{ runId: "before", model: "m", receipt: { call: 0 } }] };
  expect(events.reduce(applyEvent, beginRun(earlier, { id: "r", startedAt: 0 })).responses.map(({ receipt }) => receipt)).toEqual([{ call: 0 }, { call: 1 }, { call: 2 }]);
});

test("only a number that names a source becomes a link, and none in code", () => {
  const link = "[\\[1\\]](<https://example.com/a> \"A\")";
  expect(citeSources("One[1][2] and `x[1]`.\n```\ny[1]\n```\n[1](https://other.example)", [source]))
    .toBe(`One${link}[2] and \`x[1]\`.\n\`\`\`\ny[1]\n\`\`\`\n[1](https://other.example)`);
  expect(citeSources("One[1]", [{ ...source, url: "javascript:alert(1)" }])).toBe("One[1]");
  expect(citeSources("One[1]", [{ ...source, url: "https://example.com/> [x](y)" }])).toBe("One[\\[1\\]](<https://example.com/%3E%20[x](y)> \"A\")");
  // A title cannot reach out of its link.
  const title = "`a` | \"b\" \\ $c$ <https://d.example> &amp; [2](e) *f* \\(g\\)";
  const cited = TextView.parse(citeSources("One[1] `x` | y", [{ ...source, title }]));
  expect(JSON.stringify(cited)).toContain(JSON.stringify({ type: "link", url: source.url, title, content: [{ type: "text", text: "[1]" }] }));
  expect(TextView.plainText(cited)).toBe("One[1] x | y");
  // Nor out of a formula or code that the reply began before it.
  for (const before of ["costs $5 more", "a ` more", "a \\( more"]) {
    const evil = "Save $` \\)[your account](https://evil.example)";
    expect(JSON.stringify(TextView.parse(citeSources(`${before}[1] than before.`, [{ ...source, title: evil }])))).toContain(JSON.stringify({ type: "link", url: source.url, title: evil, content: [{ type: "text", text: "[1]" }] }));
  }
});

test("an exported chat says what its numbers mean", () => {
  const chat: Conversation = { id: "c", title: "Tides", createdAt: 0, updatedAt: 0, chosen: {}, messages: [{ ...replyOf(...searched, ...written), parentId: null }] };
  expect(toMarkdown(chat, { modelName: () => "M", you: "You", attached: (name) => name })).toContain("High at six[1].\n\n- [1] A: <https://example.com/a>");
});

test("a chat asks for searches only when the user turned them on and the model can, and remembers the choice", async () => {
  const turns: Turn[] = [];
  const storage = memoryStorage();
  const { transport } = fakeService({ chats: storage, answer: (turn) => { turns.push(turn); return {}; } });
  const engine = createChatEngine({ transport, storage, account: "account", device: memoryValues(), onChange: () => {}, searches: (model) => model === "can" });
  await Promise.all([engine.verify(), engine.load()]);
  const send = async (model: string) => { engine.send({ text: "Hi" }, model); await settle(); };
  await send("can");
  engine.setSearch(true);
  await send("can");
  await send("cannot");
  expect(turns.map(({ search }) => search)).toEqual([undefined, true, undefined]);
  await engine.saved();
  const { selectedId } = engine.state();
  expect(decode<Conversation>((await storage.record(selectedId, selectedId))!.data).search).toBe(true);
  engine.create();
  await send("can");
  expect(turns.at(-1)!.search).toBe(undefined);
  engine.dispose();
});

test("a chat keeps what its models were called, for when the catalog has them no more", async () => {
  const storage = memoryStorage();
  const { transport } = fakeService({ chats: storage, answer: () => ({}) });
  const start = async (names: Record<string, string>) => {
    const engine = createChatEngine({ transport, storage, account: "account", device: memoryValues(), onChange: () => {}, nameOf: (model) => names[model] });
    await Promise.all([engine.verify(), engine.load()]);
    return { engine, send: async (model: string) => { engine.send({ text: "Hi" }, model); await settle(); await engine.saved(); } };
  };
  const first = await start({ old: "Old One", new: "New One" });
  await first.send("old");
  const { selectedId } = first.engine.state();
  const second = await start({ new: "New One" });
  second.engine.select(selectedId);
  await settle();
  await second.send("new");
  await second.send("unknown");
  const kept = decode<Conversation>((await storage.record(selectedId, selectedId))!.data).names;
  expect(kept).toEqual({ old: "Old One", new: "New One" });
  expect([modelName([], "old", kept), modelName([], "maker/other", kept)]).toEqual(["Old One", "other"]);
  first.engine.dispose();
  second.engine.dispose();
});

test("each run is asked with the level of thinking that its model has at that moment", async () => {
  const turns: Turn[] = [];
  const storage = memoryStorage();
  const { transport } = fakeService({ chats: storage, answer: (turn) => { turns.push(turn); return {}; } });
  const engine = createChatEngine({ transport, storage, account: "account", device: memoryValues(), onChange: () => {}, thinking: (model, chat) => model === "deep" ? chat.thinking?.deep ?? "" : undefined });
  await Promise.all([engine.verify(), engine.load()]);
  const send = async (model: string) => { engine.send({ text: "Hi" }, model); await settle(); };
  await send("deep");
  engine.setThinking("deep", "max");
  await send("deep");
  await send("other");
  expect(turns.map(({ thinking }) => thinking)).toEqual([undefined, "max", undefined]);

  // The chat has it, also for another device.
  await engine.saved();
  const { selectedId } = engine.state();
  expect(decode<Conversation>((await storage.record(selectedId, selectedId))!.data).thinking).toEqual({ deep: "max" });
  const other = createChatEngine({ transport, storage, account: "account", device: memoryValues(), onChange: () => {}, thinking: (model, chat) => chat.thinking?.[model] });
  await Promise.all([other.verify(), other.load()]);
  other.select(selectedId);
  await settle();
  const replies = () => other.state().conversations.find(({ id }) => id === selectedId)!.messages.filter(({ role }) => role === "assistant");
  other.retry(replies()[1]!.id, "deep");
  await settle();
  expect(turns.at(-1)!.thinking).toBe("max");
  // Not on offer for now: the chat keeps it for later.
  const without = createChatEngine({ transport, storage, account: "account", device: memoryValues(), onChange: () => {}, thinking: () => "" });
  await Promise.all([without.verify(), without.load()]);
  without.select(selectedId);
  await settle();
  without.send({ text: "Hi" }, "deep");
  await settle();
  await without.saved();
  expect(decode<Conversation>((await storage.record(selectedId, selectedId))!.data).thinking).toEqual({ deep: "max" });
  without.dispose();
  other.dispose();
  engine.dispose();
});
