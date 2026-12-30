import { expect, test } from "nsh/test";
import { completionsTransport, httpError } from "./completions";
import { createChatEngine } from "./engine";
import { ChatError, type AssistantMessage, type ChatTransport, type ReplyEvent } from "./types";

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

/** A transport whose replies the test writes event by event. */
function scripted(verify: () => Promise<void> = async () => {}) {
  const requests: { sent: string[]; signal: AbortSignal; push: (event: ReplyEvent) => void; end: (error?: Error) => void }[] = [];
  const transport: ChatTransport = {
    verify,
    listModels: async () => [],
    reply({ messages }, signal) {
      let controller!: ReadableStreamDefaultController<ReplyEvent>;
      const stream = new ReadableStream<ReplyEvent>({ start: (value) => { controller = value; } });
      requests.push({
        sent: messages.map(({ text }) => text), signal,
        push: (event) => controller.enqueue(event),
        end: (error) => error ? controller.error(error) : controller.close(),
      });
      return stream;
    },
  };
  return { transport, requests };
}

async function ready(verify?: () => Promise<void>) {
  const { transport, requests } = scripted(verify);
  const engine = createChatEngine({ transport, onChange: () => {} });
  await engine.verify();
  const messages = () => engine.state().conversations.find(({ id }) => id === engine.state().selectedId)!.messages;
  return { engine, requests, messages, last: () => messages().at(-1) as AssistantMessage };
}

test("nothing is sent before the channel is verified, or after it fails", async () => {
  let pass = false;
  const { engine, requests } = await ready(async () => { if (!pass) throw new ChatError("verification", "No match."); });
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
  expect([last().text, last().status, last().verification]).toEqual(["Hel", "stopped", undefined]);
});

test("a stream that ends without finishing is an error, not a reply", async () => {
  const { engine, requests, last } = await ready();
  engine.send({ text: "one" }, "m");
  requests[0]!.push({ type: "text", text: "partial" });
  requests[0]!.end();
  await settle();
  expect([last().text, last().status, last().error?.kind]).toEqual(["partial", "error", "interrupted"]);
});

test("retry and edit replace what follows", async () => {
  const { engine, requests, messages, last } = await ready();
  const answer = async (text: string) => {
    requests.at(-1)!.push({ type: "text", text });
    requests.at(-1)!.push({ type: "finish", truncated: false });
    requests.at(-1)!.end();
    await settle();
  };
  engine.send({ text: "one" }, "m");
  await answer("first");
  engine.send({ text: "two" }, "m");
  await answer("second");
  expect(requests[1]!.sent).toEqual(["one", "first", "two"]);
  engine.retry(last().id, "m");
  expect(requests[2]!.sent).toEqual(["one", "first", "two"]);
  await answer("again");
  engine.edit(messages()[0]!.id, "changed", "m");
  expect(requests[3]!.sent).toEqual(["changed"]);
  await answer("new");
  expect(messages().map(({ text }) => text)).toEqual(["changed", "new"]);
});

test("a reply keeps streaming into its conversation while another is open", async () => {
  const { engine, requests, messages } = await ready();
  engine.send({ text: "one" }, "m");
  const first = engine.state().selectedId;
  engine.create();
  requests[0]!.push({ type: "text", text: "late" });
  await settle();
  expect(messages().length).toBe(0);
  engine.select(first);
  expect(messages().at(-1)!.text).toBe("late");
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
  expect(httpError(429, '{"error":{"code":"rate_limit_exceeded","message":"x"}}').kind).toBe("rateLimit");
  await expect(read(streamed('data: {"error":{"code":"insufficient_quota","message":"x"}}\n\n'))).rejects.toMatchObject({ kind: "quota" });
});
