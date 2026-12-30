import { expect, test } from "nsh/test";
import { completionsTransport, httpError } from "./completions";
import { createChatEngine } from "./engine";
import { groupConversations, searchConversations, toJson, toMarkdown } from "./history";
import { type ChatStorage, memoryStorage } from "./storage";
import { activePath, textOf, versionsOf } from "./tree";
import { ChatError, type AssistantMessage, type ChatTransport, type CompletionRequest, type Conversation, type ReplyEvent } from "./types";

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

/** A transport whose replies the test writes event by event. A title request is answered at once. */
function scripted(verify: () => Promise<void> = async () => {}) {
  const requests: { sent: string[]; request: CompletionRequest; signal: AbortSignal; push: (event: ReplyEvent) => void; end: (error?: Error) => void }[] = [];
  const titles: string[][] = [];
  const transport: ChatTransport = {
    verify,
    listModels: async () => [],
    reply(request, signal) {
      if (request.purpose === "title") {
        titles.push(request.messages.map(textOf));
        return (async function* () { yield { type: "text", text: '"A short title."' } as const; })();
      }
      let controller!: ReadableStreamDefaultController<ReplyEvent>;
      const stream = new ReadableStream<ReplyEvent>({ start: (value) => { controller = value; } });
      requests.push({
        sent: request.messages.map(textOf), request, signal,
        push: (event) => controller.enqueue(event),
        end: (error) => error ? controller.error(error) : controller.close(),
      });
      return stream;
    },
  };
  return { transport, requests, titles };
}

async function ready(options: { verify?: () => Promise<void>; storage?: ChatStorage } = {}) {
  const { transport, requests, titles } = scripted(options.verify);
  const storage = options.storage ?? memoryStorage();
  const engine = createChatEngine({ transport, storage, onChange: () => {} });
  await Promise.all([engine.verify(), engine.load()]);
  const conversation = () => engine.state().conversations.find(({ id }) => id === engine.state().selectedId)!;
  const messages = () => activePath(conversation());
  return {
    engine, requests, titles, storage, conversation, messages,
    last: () => messages().at(-1) as AssistantMessage,
    texts: () => messages().map(textOf),
    answer: async (text: string, truncated = false) => {
      requests.at(-1)!.push({ type: "text", text });
      requests.at(-1)!.push({ type: "finish", truncated });
      requests.at(-1)!.end();
      await settle();
    },
  };
}

test("nothing is sent before the channel is verified, or after it fails", async () => {
  let pass = false;
  const { engine, requests } = await ready({ verify: async () => { if (!pass) throw new ChatError("verification", "No match."); } });
  expect(engine.state().channel).toEqual({ state: "failed", detail: "No match." });
  expect(engine.send({ text: "secret" }, "m")).toBe(false);
  pass = true;
  const checking = engine.verify();
  expect(engine.send({ text: "secret" }, "m")).toBe(false);
  await checking;
  expect(requests.length).toBe(0);
  expect(engine.send({ text: "hello" }, "m")).toBe(true);
  expect(requests.length).toBe(1);
});

test("an unreachable service blocks sending but is not a failed check", async () => {
  const { engine } = await ready({ verify: async () => { throw new ChatError("network", "Could not reach the service."); } });
  expect(engine.state().channel.state).toBe("unreachable");
  expect(engine.send({ text: "secret" }, "m")).toBe(false);
});

test("a proof lost during a reply blocks the next message", async () => {
  const { engine, requests, last } = await ready();
  engine.send({ text: "one" }, "m");
  requests[0]!.end(new ChatError("verification", "The key changed."));
  await settle();
  expect(last().error).toEqual({ kind: "verification", message: "The key changed." });
  expect(engine.state().channel.state).toBe("failed");
  engine.retry(last().id, "m");
  expect(requests.length).toBe(1);
});

test("a stopped reply keeps its text and ignores what arrives later", async () => {
  const { engine, requests, last } = await ready();
  engine.send({ text: "one" }, "m");
  requests[0]!.push({ type: "verification", verification: { state: "verifying" } });
  requests[0]!.push({ type: "text", text: "Hel" });
  await settle();
  engine.stop();
  expect(requests[0]!.signal.aborted).toBe(true);
  requests[0]!.push({ type: "text", text: "lo" });
  await settle();
  expect([textOf(last()), last().status, last().verification]).toEqual(["Hel", "stopped", undefined]);
});

test("a stream that ends without finishing is an error, not a reply", async () => {
  const { engine, requests, last } = await ready();
  engine.send({ text: "one" }, "m");
  requests[0]!.push({ type: "text", text: "partial" });
  requests[0]!.end();
  await settle();
  expect([textOf(last()), last().status, last().error?.kind]).toEqual(["partial", "error", "interrupted"]);
});

test("asking again and editing add versions, and each keeps what followed it", async () => {
  const { engine, requests, conversation, messages, last, texts, answer } = await ready();
  engine.send({ text: "one" }, "m");
  await answer("first");
  engine.send({ text: "two" }, "m");
  await answer("second");
  expect(requests[1]!.sent).toEqual(["one", "first", "two"]);
  engine.retry(last().id, "m");
  expect(requests[2]!.sent).toEqual(["one", "first", "two"]);
  await answer("again");
  expect(texts()).toEqual(["one", "first", "two", "again"]);
  expect(versionsOf(conversation(), last()).map(textOf)).toEqual(["second", "again"]);
  engine.switchVersion(last().id, -1);
  expect(texts()).toEqual(["one", "first", "two", "second"]);

  engine.edit(messages()[0]!.id, "changed", "m");
  expect(requests[3]!.sent).toEqual(["changed"]);
  await answer("new");
  expect(texts()).toEqual(["changed", "new"]);
  engine.switchVersion(messages()[0]!.id, -1);
  // The version chosen further down is still the one shown.
  expect(texts()).toEqual(["one", "first", "two", "second"]);
  engine.switchVersion(messages()[0]!.id, -1);
  expect(texts()[0]).toBe("one");
});

test("a reply cut off at the length limit goes on in the same message", async () => {
  const { engine, requests, last, texts, answer } = await ready();
  engine.send({ text: "one" }, "m");
  await answer("Once upon", true);
  expect(last().truncated).toBe(true);
  engine.resume(last().id);
  expect([requests[1]!.request.resume, requests[1]!.sent]).toEqual([true, ["one", "Once upon"]]);
  await answer(" a time.");
  expect(texts()).toEqual(["one", "Once upon a time."]);
  expect(last().truncated).toBe(undefined);
});

test("a reply keeps streaming into its conversation while another is open", async () => {
  const { engine, requests, messages, texts } = await ready();
  engine.send({ text: "one" }, "m");
  const first = engine.state().selectedId;
  engine.create();
  requests[0]!.push({ type: "text", text: "late" });
  await settle();
  expect(messages().length).toBe(0);
  engine.select(first);
  expect(texts().at(-1)).toBe("late");
});

test("the first reply names the conversation, unless the user did", async () => {
  const { engine, titles, conversation, answer } = await ready();
  engine.send({ text: "What is dew?\nPlease be short." }, "m");
  expect(conversation().title).toBe("What is dew?");
  await answer("Water.");
  expect(conversation().title).toBe("A short title");
  engine.create();
  engine.send({ text: "two" }, "m");
  engine.rename(conversation().id, " Mine ");
  await answer("2");
  expect(conversation().title).toBe("Mine");
  expect(titles).toEqual([["What is dew?\nPlease be short.", "Water."]]);
});

test("a temporary chat never reaches storage or the title request, and is gone once left", async () => {
  const written: string[] = [];
  const memory = memoryStorage();
  const { engine, titles, conversation, answer } = await ready({
    storage: { ...memory, set: (key, data) => { written.push(key + data); return memory.set(key, data); } },
  });
  engine.create(true);
  engine.send({ text: "between us" }, "m");
  await answer("sure");
  engine.rename(conversation().id, "x");
  engine.pin(conversation().id, true);
  const { id } = conversation();
  expect(toJson(engine.state().conversations, 0)).not.toContain("between us");
  engine.create();
  await engine.saved();
  expect([written, titles]).toEqual([[], []]);
  expect(engine.state().conversations.some((chat) => chat.id === id)).toBe(false);
});

test("chats and instructions come back after a restart; deleted ones do not", async () => {
  const storage = memoryStorage();
  const before = await ready({ storage });
  before.engine.setInstructions("Answer in French.");
  before.engine.send({ text: "keep" }, "m");
  await before.answer("kept");
  before.engine.create();
  before.engine.send({ text: "drop" }, "m");
  before.engine.remove(before.conversation().id);
  before.engine.create();
  before.engine.send({ text: "cut off by the restart" }, "m");
  await before.engine.saved();

  const after = await ready({ storage });
  const saved = after.engine.state().conversations.filter(({ messages }) => messages.length);
  expect(saved.map((chat) => textOf(chat.messages[0]!)).sort()).toEqual(["cut off by the restart", "keep"]);
  expect(saved.flatMap(({ messages }) => messages).some((message) => message.role === "assistant" && message.status === "streaming")).toBe(false);
  after.engine.send({ text: "hi" }, "m");
  expect(after.requests[0]!.request.instructions).toBe("Answer in French.");
  after.engine.removeAll();
  await after.engine.saved();
  expect((await storage.entries()).map(([key]) => key)).toEqual(["settings"]);
});

test("a chat saved by a newer version is reported and left as it is", async () => {
  const newer = JSON.stringify({ version: 2, value: { anything: true } });
  const storage = memoryStorage([["conversation/a", newer]]);
  const { engine } = await ready({ storage });
  expect(engine.state().history).toEqual({ state: "ready", unreadable: 1 });
  await engine.saved();
  expect(await storage.entries()).toEqual([["conversation/a", newer]]);
});

function chat(id: string, title: string, updatedAt: number, texts: string[] = [], extra: Partial<Conversation> = {}): Conversation {
  return {
    id, title, createdAt: updatedAt, updatedAt, chosen: {}, ...extra,
    messages: texts.map((text, at) => ({
      id: `${id}${at}`, parentId: at ? `${id}${at - 1}` : null, createdAt: updatedAt, parts: [{ type: "text", text }],
      ...(at % 2 ? { role: "assistant", model: "m", status: "done" } : { role: "user" }),
    })),
  };
}

test("search reads titles and messages, in any script", () => {
  const chats = [
    chat("a", "Dinner", 1, ["How long do I boil eggs?", "Seven minutes."]),
    chat("b", "端到端加密", 2, ["用中文解释", "消息在你的设备上加密。"]),
  ];
  const ids = (query: string) => searchConversations(chats, query).map(({ conversation }) => conversation.id);
  expect(ids("DINNER")).toEqual(["a"]);
  expect(ids("minutes seven")).toEqual(["a"]);
  expect(searchConversations(chats, "设备")[0]!.snippet).toContain("你的设备上");
  expect(ids("")).toEqual([]);
  expect(ids("lunch")).toEqual([]);
});

test("the list is grouped by calendar day, pinned chats first", () => {
  const at = (day: number, hour: number) => new Date(2026, 11, day, hour).getTime();
  const chats = [
    chat("old", "", at(1, 12)), chat("week", "", at(24, 0)), chat("yesterday", "", at(29, 0)),
    chat("today", "", at(30, 0)), chat("pinned", "", at(1, 1), [], { pinned: true }),
  ];
  expect(groupConversations(chats, at(30, 9)).map(({ title, conversations }) => [title, conversations[0]!.id])).toEqual([
    ["Pinned", "pinned"], ["Today", "today"], ["Yesterday", "yesterday"], ["Previous 7 days", "week"], ["Older", "old"],
  ]);
});

test("an export holds the shown path as Markdown, and every version as JSON", async () => {
  const { engine, conversation, last, answer } = await ready();
  engine.send({ text: "Hi", attachments: [{ type: "file", id: "f", name: "notes.txt", mediaType: "text/plain", size: 3, text: "abc" }] }, "m");
  await answer("Hello");
  engine.retry(last().id, "m");
  await answer("Hello again");
  expect(toMarkdown(conversation(), () => "Model")).toBe("# A short title\n\n## You\n\n> Attached: notes.txt\n\nHi\n\n## Model\n\nHello again\n");
  const exported = JSON.parse(toJson(engine.state().conversations, 0));
  expect([exported.version, exported.conversations[0].messages.length]).toEqual([1, 3]);
});

test("a file is sent as its text, instructions first", async () => {
  let body = "";
  const transport = completionsTransport({
    baseUrl: "https://service.test/v1", verify: async () => {},
    fetch: async (_, init) => { body = String(init?.body); return streamed("data: [DONE]\n\n"); },
  });
  const [message] = chat("a", "", 0, ["Summarize"]).messages;
  const file = { type: "file", id: "f", name: "a.md", mediaType: "text/markdown", size: 5, text: "# Hey" } as const;
  for await (const _ of transport.reply({
    model: "m", instructions: "Be brief.", messages: [{ ...message!, parts: [file, ...message!.parts] }],
  }, new AbortController().signal));
  expect(JSON.parse(body).messages).toEqual([
    { role: "system", content: "Be brief." },
    { role: "user", content: [{ type: "text", text: "File: a.md\n\n# Hey" }, { type: "text", text: "Summarize" }] },
  ]);
});

function streamed(...parts: string[]) {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(parts.join(""));
  // One byte at a time splits every character, line end and event.
  return new Response(new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
      controller.close();
    },
  }), { headers: { "Content-Type": "text/event-stream" } });
}

async function read(response: Response) {
  const transport = completionsTransport({ baseUrl: "https://service.test/v1", fetch: async () => response, verify: async () => {} });
  const events: ReplyEvent[] = [];
  for await (const event of transport.reply({ model: "m", messages: [] }, new AbortController().signal)) events.push(event);
  return events;
}

test("a stream is read whatever its chunks and line ends", async () => {
  const events = await read(streamed(
    ": comment\r\n\r\n",
    'data: {"choices":[{"delta":{"reasoning_content":"想"}}]}\r\n\r\n',
    'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n',
  ));
  expect(events).toEqual([
    { type: "reasoning", text: "想" }, { type: "text", text: "你好" }, { type: "finish", truncated: true },
  ]);
});

test("used-up credit is told apart from a rate limit", async () => {
  expect(httpError(402, "").kind).toBe("quota");
  expect(httpError(429, '{"error":{"code":"insufficient_quota","message":"x"}}').kind).toBe("quota");
  expect(httpError(404, '{"error":{"code":"model_not_found","message":"x"}}').kind).toBe("modelUnavailable");
  expect(httpError(429, '{"error":{"code":"rate_limit_exceeded","message":"x"}}').kind).toBe("rateLimit");
  await expect(read(streamed('data: {"error":{"code":"insufficient_quota","message":"x"}}\n\n'))).rejects.toMatchObject({ kind: "quota" });
});
