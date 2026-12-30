import { expect, test } from "nsh/test";
import { completionsClient, httpError } from "./completions";
import { sampleService } from "../pilot/runs";
import { createChatEngine } from "./engine";
import { groupConversations, nearlyFull, searchConversations, toJson, toMarkdown } from "./history";
import { displayMath } from "./markdown";
import { verificationOf } from "./reply";
import { type ChatStorage, memoryStorage, memoryValues, plainStorage } from "./storage";
import { recordsOf } from "./stored";
import { activePath, reveal, textOf, versionsOf } from "./tree";
import { ChatError, type AssistantMessage, type ChatTransport, type Conversation, type ReplyEvent, type RunEvent, type Turn } from "./types";

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

/** A service whose runs the test writes event by event. It keeps them whoever is reading. */
function scripted(verify: () => Promise<void> = async () => {}) {
  const runs: ReturnType<typeof newRun>[] = [];
  const cancelled: string[] = [];
  const failures: ChatError[] = [];
  function newRun(turn: Turn) {
    const events: RunEvent[] = [];
    let over = false;
    const later = () => {
      let resolve = () => {};
      let reject = (_error: Error) => {};
      const promise = new Promise<void>((...settlers) => { [resolve, reject] = settlers; });
      return { promise, resolve, reject };
    };
    let change = later();
    const changed = (error?: Error) => {
      const { promise, resolve, reject } = change;
      change = later();
      promise.catch(() => {});
      if (error) reject(error);
      else resolve();
    };
    return {
      turn, sent: turn.messages.map(textOf), events,
      push(...added: ReplyEvent[]) {
        for (const event of added) events.push({ cursor: events.length + 1, event });
        changed();
      },
      end(state: "done" | "stopped" = "done") {
        if (over) return;
        over = true;
        this.push({ type: "end", state });
      },
      /** Breaks the stream of whoever reads now; the run stays. */
      lose(error: Error = new ChatError("interrupted", "Lost.")) { changed(error); },
      async *read(after: number): AsyncGenerator<RunEvent> {
        for (let at = after; ;) {
          const next = change.promise;
          while (at < events.length) yield events[at++]!;
          if (over) return;
          await next;
        }
      },
    };
  }
  const transport: ChatTransport = {
    verify,
    listModels: async () => [],
    async start(turn) {
      if (!runs.some((run) => run.turn.id === turn.id)) runs.push(newRun(turn));
      const failure = failures.shift();
      if (failure) throw failure;
    },
    follow(id, after) {
      const run = runs.find(({ turn }) => turn.id === id);
      if (!run) throw new ChatError("runNotFound", "Unknown.");
      return run.read(after);
    },
    async cancel(id) {
      cancelled.push(id);
      const run = runs.find(({ turn }) => turn.id === id);
      run?.end("stopped");
    },
  };
  return { transport, requests: runs, cancelled, failures };
}

async function ready(options: { silence?: number; verify?: () => Promise<void>; storage?: ChatStorage; service?: ReturnType<typeof scripted> } = {}) {
  const service = options.service ?? scripted(options.verify);
  const { transport, requests, cancelled, failures } = service;
  const storage = options.storage ?? memoryStorage();
  const engine = createChatEngine({ transport, storage, onChange: () => {}, retryDelay: () => 1, silence: options.silence });
  await Promise.all([engine.verify(), engine.load()]);
  const conversation = () => engine.state().conversations.find(({ id }) => id === engine.state().selectedId)!;
  const messages = () => activePath(conversation());
  return {
    engine, service, requests, cancelled, failures, storage, conversation, messages,
    last: () => messages().at(-1) as AssistantMessage,
    texts: () => messages().map(textOf),
    answer: async (text: string, truncated = false) => {
      requests.at(-1)!.push({ type: "text", text }, { type: "finish", cut: truncated ? "length" : undefined });
      if (requests.at(-1)!.turn.title) requests.at(-1)!.push({ type: "title", title: '"A short title."' });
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

test("a proof lost during a reply blocks the next message, and the reply goes on once it is back", async () => {
  const { engine, requests, last } = await ready();
  engine.send({ text: "one" }, "m");
  await settle();
  requests[0]!.lose(new ChatError("verification", "The key changed."));
  await settle();
  expect(engine.state().channel).toEqual({ state: "failed", detail: "The key changed." });
  engine.create();
  expect(engine.send({ text: "two" }, "m")).toBe(false);
  requests[0]!.push({ type: "text", text: "late" });
  requests[0]!.push({ type: "finish" });
  requests[0]!.end();
  engine.select(engine.state().conversations.find(({ messages: { length } }) => length)!.id);
  expect(textOf(last())).toBe("");
  await engine.verify();
  await settle();
  expect([textOf(last()), last().status, requests.length]).toEqual(["late", "done", 1]);
});

test("a stopped reply keeps its text and ignores what arrives later", async () => {
  const { engine, requests, cancelled, last } = await ready();
  engine.send({ text: "one" }, "m");
  requests[0]!.push({ type: "verification", verification: { state: "verifying" } }, { type: "text", text: "Hel" });
  await settle();
  engine.stop();
  requests[0]!.push({ type: "text", text: "lo" });
  await settle();
  expect([textOf(last()), last().status, verificationOf(last())]).toEqual(["Hel", "stopped", undefined]);
  expect(cancelled).toEqual([requests[0]!.turn.id]);
});

test("a lost stream is not a stop: the reply goes on where it was", async () => {
  const { engine, requests, cancelled, last } = await ready();
  engine.send({ text: "one" }, "m");
  requests[0]!.push({ type: "text", text: "Once " });
  await settle();
  requests[0]!.lose();
  requests[0]!.push({ type: "text", text: "upon" });
  expect(last().status).toBe("streaming");
  await settle();
  await settle();
  requests[0]!.push({ type: "finish" });
  requests[0]!.end();
  await settle();
  expect([textOf(last()), last().status, requests.length, cancelled]).toEqual(["Once upon", "done", 1, []]);
  expect(engine.state().reconnecting).toEqual([]);
});

test("a reload in the middle of a reply goes on with it; both events and text arrive once", async () => {
  const before = await ready();
  before.engine.send({ text: "one" }, "m");
  before.requests[0]!.push({ type: "text", text: "Once " });
  await settle();
  // Saves the text so far together with its place in the run.
  before.engine.pin(before.conversation().id, true);
  await before.engine.saved();
  before.engine.dispose();
  await settle();

  const after = await ready({ storage: before.storage, service: before.service });
  after.engine.select(after.engine.state().conversations.find(({ pinned }) => pinned)!.id);
  expect([after.texts(), after.last().status]).toEqual([["one", "Once "], "streaming"]);
  expect(after.engine.send({ text: "two" }, "m")).toBe(false);
  await after.answer("upon");
  expect([after.texts(), after.last().status, after.last().run.state]).toEqual([["one", "Once upon"], "done", "over"]);
  expect([after.requests.length, after.cancelled]).toEqual([1, []]);
});

test("a reply that ended while away is there on return, marked until it is read", async () => {
  const before = await ready();
  before.engine.send({ text: "one" }, "m");
  const { id } = before.conversation();
  await before.engine.saved();
  before.engine.dispose();
  await before.answer("Done.");

  const after = await ready({ storage: before.storage, service: before.service });
  await settle();
  const chat = () => after.engine.state().conversations.find((conversation) => conversation.id === id)!;
  expect([chat().unread, chat().title, textOf(chat().messages[1]!)]).toEqual([true, "A short title", "Done."]);
  after.engine.select(id);
  expect(chat().unread).toBe(undefined);
  await after.engine.saved();
  expect((await ready({ storage: before.storage, service: before.service })).engine.state().conversations.some(({ unread }) => unread)).toBe(false);
});

test("a stop in one view ends the reply in the other", async () => {
  const first = await ready();
  first.engine.send({ text: "one" }, "m");
  first.requests[0]!.push({ type: "text", text: "Hel" });
  await settle();
  await first.engine.saved();
  const second = await ready({ storage: first.storage, service: first.service });
  second.engine.select(first.conversation().id);
  await settle();
  second.engine.stop();
  await settle();
  for (const view of [first, second]) expect([view.texts(), view.last().status, view.last().run.state]).toEqual([["one", "Hel"], "stopped", "over"]);
  expect(first.conversation().unread).toBe(undefined);
});

test("an event that comes twice counts once", async () => {
  const { engine, requests, last } = await ready();
  engine.send({ text: "one" }, "m");
  const run = requests[0]!;
  run.push({ type: "text", text: "a" }, { type: "text", text: "b" });
  await settle();
  // The service repeats itself after the stream was lost.
  run.read = async function* () { yield* run.events; };
  run.lose();
  run.push({ type: "text", text: "c" }, { type: "finish" }, { type: "end", state: "done" });
  await settle();
  await settle();
  expect([textOf(last()), last().status, last().run.state]).toEqual(["abc", "done", "over"]);
});

test("a start whose answer is lost is looked up, never run twice", async () => {
  const { engine, requests, failures, last, answer } = await ready();
  failures.push(new ChatError("network", "No answer."));
  engine.send({ text: "one" }, "m");
  expect(engine.send({ text: "one" }, "m")).toBe(false);
  await settle();
  await answer("Here.");
  expect([textOf(last()), last().status, requests.length]).toEqual(["Here.", "done", 1]);
});

test("a connection that dies without a word is opened again; one that only waits is not", async () => {
  const service = scripted();
  const { follow } = service.transport;
  let opened = 0;
  let closed = 0;
  service.transport.follow = (id, after, signal) => {
    signal.addEventListener("abort", () => { closed += 1; });
    opened += 1;
    if (opened > 1) return follow(id, after, signal);
    return (async function* () {
      for (let beat = 0; beat < 6; beat += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        yield "alive" as const;
      }
      await new Promise(() => {});
    })();
  };
  const { engine, requests, last } = await ready({ service, silence: 40 });
  engine.send({ text: "one" }, "m");
  requests[0]!.push({ type: "text", text: "Here." }, { type: "finish" });
  requests[0]!.end();
  await new Promise((resolve) => setTimeout(resolve, 55));
  expect([opened, closed]).toEqual([1, 0]);
  await new Promise((resolve) => setTimeout(resolve, 80));
  expect([opened, textOf(last()), last().status, requests.length]).toEqual([2, "Here.", "done", 1]);
});

test("a run the service no longer knows is interrupted, not stopped, and can go on", async () => {
  const before = await ready();
  before.engine.send({ text: "one" }, "m");
  before.requests[0]!.push({ type: "text", text: "Once" });
  await settle();
  before.engine.pin(before.conversation().id, true);
  await before.engine.saved();
  before.engine.dispose();

  const after = await ready({ storage: before.storage });
  await settle();
  after.engine.select(before.conversation().id);
  expect([after.last().status, after.requests.length]).toEqual(["interrupted", 0]);
  after.engine.resume(after.last().id);
  expect([after.requests[0]!.turn.resume, after.requests[0]!.sent]).toEqual([true, ["one", "Once"]]);
  await after.answer(" more");
  expect([after.texts(), after.last().status]).toEqual([["one", "Once more"], "done"]);
});

test("a refused start is an error, and a stop that cannot be delivered is tried again", async () => {
  const { engine, service, failures, last, requests } = await ready();
  failures.push(new ChatError("quota", "Used up."));
  engine.send({ text: "one" }, "m");
  await settle();
  expect([last().status, last().error?.kind, last().run.state]).toEqual(["error", "quota", "over"]);
  engine.retry(last().id, "m");
  await settle();
  const { cancel } = service.transport;
  let tries = 0;
  service.transport.cancel = async (id) => {
    if (++tries < 3) throw new ChatError("network", "No answer.");
    return cancel(id);
  };
  engine.stop();
  expect([last().status, last().run.state]).toEqual(["stopped", "cancelling"]);
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect([tries, last().run.state, requests.length]).toEqual([3, "over", 2]);
});

test("the sample service goes on by the clock, for every tab", async () => {
  let now = 0;
  const storage = memoryValues();
  const tab = () => sampleService({ state: () => "normal", models: () => [], storage, now: () => now, pace: 1 });
  const { signal } = new AbortController();
  const turn: Turn = { id: "r", model: "m", title: true, messages: [{ role: "user", id: "u", parentId: null, createdAt: 0, parts: [{ type: "text", text: "Hi" }] }] };
  const first = tab();
  await first.start(turn, signal);
  now = 40;
  await tab().start(turn, signal);
  await tab().cancel("r");
  now = 100_000;
  const events = async (service: ChatTransport, after: number) => {
    const seen: RunEvent[] = [];
    for await (const item of service.follow("r", after, signal)) if (item !== "alive") seen.push(item);
    return seen;
  };
  const back = await events(tab(), 0);
  expect(back.map(({ event }) => event.type)).toEqual(["snapshot", "end"]);
  expect(await events(first, back[0]!.cursor)).toEqual(back.slice(1));
  expect(back[1]!.event).toEqual({ type: "end", state: "stopped" });
  // A tab that had read past the moment of the stop still hears of it.
  expect((await events(first, back[0]!.cursor + 3)).map(({ event }) => event)).toEqual([{ type: "end", state: "stopped" }]);
});

test("what the service has written so far replaces what the client holds", async () => {
  const { engine, requests, last } = await ready();
  engine.send({ text: "one" }, "m");
  requests[0]!.push({ type: "text", text: "On" });
  requests[0]!.push({ type: "snapshot", parts: [{ type: "reasoning", text: "Hm.", ms: 900 }, { type: "text", text: "Once" }] }, { type: "text", text: " upon" });
  await settle();
  expect(last().parts).toEqual([{ type: "reasoning", text: "Hm.", ms: 900 }, { type: "text", text: "Once upon" }]);
});

test("text after a tool starts anew, and text after reasoning goes on", () => {
  const tool = { type: "tool", callId: "c", name: "search", state: "output-available", input: {}, output: {} } as const;
  const text = (value: string) => ({ type: "text", text: value }) as const;
  const [, reply] = chat("a", "", 0, ["one", "two"]).messages;
  expect(textOf({ ...reply!, parts: [tool, text("Let me "), { type: "reasoning", text: "Hm.", ms: 1 }, text("look."), tool, tool, text("Found.")] })).toBe("Let me look.\n\nFound.");
});

test("two tabs keep each other's changes, and a message sent in both becomes two versions", async () => {
  const first = await ready();
  first.engine.send({ text: "one" }, "m");
  await first.answer("1");
  await first.engine.saved();
  const { id } = first.conversation();
  const second = await ready({ storage: first.storage, service: first.service });
  second.engine.select(id);
  await settle();
  first.engine.rename(id, "Mine");
  second.engine.pin(id, true);
  first.engine.send({ text: "two" }, "m");
  second.engine.send({ text: "zwei" }, "m");
  await settle();
  await Promise.all([first.engine.saved(), second.engine.saved()]);
  const third = await ready({ storage: first.storage, service: first.service });
  third.engine.select(id);
  await settle();
  expect([third.conversation().title, third.conversation().pinned, third.engine.state().history.unsaved]).toEqual(["Mine", true, undefined]);
  expect(third.conversation().messages.filter(({ role }) => role === "user").map(textOf).sort()).toEqual(["one", "two", "zwei"]);
});

test("a chat is written piece by piece and read when it is opened, its images apart", async () => {
  const values = memoryValues();
  const storage = plainStorage(values);
  const before = await ready({ storage });
  const image = { type: "image", id: "i", name: "a.png", dataUrl: "data:image/png;base64,AAAA" } as const;
  before.engine.send({ text: "look", attachments: [image] }, "m");
  await before.answer("I see.");
  await before.engine.saved();
  const written: string[] = [];
  const watched: ChatStorage = { ...storage, write: (record) => { written.push(record.id); return storage.write(record); } };
  const { id } = before.conversation();
  for (const key of await values.keys()) if (!key.includes("/image/")) expect(await values.getItem(key)).not.toContain("base64");

  const after = await ready({ storage: watched });
  const chat = () => after.engine.state().conversations.find((conversation) => conversation.id === id)!;
  expect([chat().title, chat().body, chat().messages.length]).toEqual(["A short title", "absent", 0]);
  after.engine.pin(id, true);
  after.engine.select(id);
  expect(after.engine.send({ text: "too early" }, "m")).toBe(false);
  await settle();
  expect(chat().messages[0]!.parts[0]).toEqual(image);
  await after.engine.saved();
  expect(written).toEqual([id]);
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
  expect(last().cut).toBe("length");
  engine.resume(last().id);
  expect([requests[1]!.turn.resume, requests[1]!.sent]).toEqual([true, ["one", "Once upon"]]);
  await answer(" a time.");
  expect(texts()).toEqual(["one", "Once upon a time."]);
  expect(last().cut).toBe(undefined);
});

test("a reply written by several runs is only as proven as its weakest one", async () => {
  const { engine, requests, last } = await ready();
  const finish = async (state: "verified" | "failed", truncated: boolean) => {
    requests.at(-1)!.push({ type: "text", text: "x" }, { type: "finish", cut: truncated ? "length" : undefined }, { type: "verification", verification: { state } });
    requests.at(-1)!.end();
    await settle();
  };
  engine.send({ text: "one" }, "m");
  await finish("failed", true);
  engine.resume(last().id);
  expect(verificationOf(last())?.state).toBe("failed");
  await finish("verified", false);
  expect([verificationOf(last())?.state, last().proofs.length]).toEqual(["failed", 2]);

  engine.retry(last().id, "m");
  await finish("verified", true);
  expect(verificationOf(last())?.state).toBe("verified");
  engine.resume(last().id);
  expect(verificationOf(last())?.state).toBe("verifying");
  engine.stop();
  expect(verificationOf(last())).toBe(undefined);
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
  const { engine, requests, conversation, answer } = await ready();
  engine.send({ text: "What is dew?\nPlease be short." }, "m");
  expect(conversation().title).toBe("What is dew?");
  await answer("Water.");
  expect(conversation().title).toBe("A short title");
  engine.create();
  engine.send({ text: "two" }, "m");
  engine.rename(conversation().id, " Mine ");
  await answer("2");
  expect(conversation().title).toBe("Mine");
  engine.send({ text: "three" }, "m");
  expect(requests.map(({ turn }) => turn.title)).toEqual([true, true, undefined]);
});

test("a temporary chat never reaches storage, gets no title, and is gone once left", async () => {
  const written: string[] = [];
  const memory = memoryStorage();
  const { engine, requests, cancelled, conversation, answer } = await ready({
    storage: { ...memory, write: (record) => { written.push(record.data); return memory.write(record); } },
  });
  engine.create(true);
  engine.send({ text: "between us" }, "m");
  await answer("sure");
  engine.rename(conversation().id, "x");
  engine.pin(conversation().id, true);
  const { id } = conversation();
  engine.send({ text: "and this" }, "m");
  expect(toJson(engine.state().conversations, 0)).not.toContain("between us");
  engine.create();
  await engine.saved();
  expect(written).toEqual([]);
  expect(requests.map(({ turn }) => [turn.temporary, turn.title])).toEqual([[true, undefined], [true, undefined]]);
  // Leaving also ends what was still being written.
  expect(cancelled).toEqual([requests[1]!.turn.id]);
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
  await before.engine.saved();

  const after = await ready({ storage });
  await after.engine.readAll();
  const saved = after.engine.state().conversations.filter(({ messages }) => messages.length);
  expect(saved.map((chat) => textOf(chat.messages[0]!))).toEqual(["keep"]);
  after.engine.send({ text: "hi" }, "m");
  expect(after.requests[0]!.turn.instructions).toBe("Answer in French.");
  after.engine.removeAll();
  await after.engine.saved();
  expect((await storage.heads()).map(({ id }) => id)).toEqual(["settings"]);
});

test("a chat saved by a newer version is reported and left as it is", async () => {
  const newer = { chat: "a", id: "a", revision: 4, data: JSON.stringify({ version: 2, value: { anything: true } }) };
  const storage = memoryStorage();
  await storage.write(newer);
  // The list can be read, but one of the messages cannot.
  for (const record of recordsOf(chat("b", "Half", 1, ["one", "two"]))) await storage.write(record);
  await storage.write({ chat: "b", id: "b1", revision: 2, data: newer.data });
  const { engine, conversation } = await ready({ storage });
  expect(engine.state().history).toEqual({ state: "ready", unreadable: 1 });
  engine.select("b");
  await settle();
  expect([conversation().body, engine.send({ text: "x" }, "m")]).toEqual(["failed", false]);
  engine.rename("b", "Renamed");
  await engine.saved();
  expect(await storage.records("a")).toEqual([newer]);
  expect((await storage.records("b")).find(({ id }) => id === "b1")!.data).toBe(newer.data);
});

test("a chat that could not be saved stays marked until it is", async () => {
  const memory = memoryStorage();
  let refuse = "";
  const { engine, answer, conversation } = await ready({
    storage: { ...memory, write: async (record) => { if (record.chat === refuse) throw new Error("Full."); return memory.write(record); } },
  });
  engine.send({ text: "one" }, "m");
  refuse = conversation().id;
  await answer("1");
  await engine.saved();
  expect(engine.state().history.unsaved).toBe(true);
  engine.create();
  engine.send({ text: "two" }, "m");
  await answer("2");
  await engine.saved();
  expect(engine.state().history.unsaved).toBe(true);
  const failed = refuse;
  refuse = "";
  engine.pin(failed, true);
  await engine.saved();
  expect([engine.state().history.unsaved, (await memory.records(failed)).length]).toEqual([undefined, 3]);
});

function chat(id: string, title: string, updatedAt: number, texts: string[] = [], extra: Partial<Conversation> = {}): Conversation {
  return {
    id, title, createdAt: updatedAt, updatedAt, chosen: {}, ...extra,
    messages: texts.map((text, at) => ({
      id: `${id}${at}`, parentId: at ? `${id}${at - 1}` : null, createdAt: updatedAt, parts: [{ type: "text", text }],
      ...(at % 2 ? { role: "assistant", model: "m", status: "done", proofs: [], run: { id: "", cursor: 0, at: 0, state: "over" } } : { role: "user" }),
    })),
  };
}

test("a formula alone on its line becomes a display formula, but not in code or in a sentence", () => {
  expect(displayMath("So:\n$$x^2$$\nand $$y$$ here")).toBe("So:\n$$\nx^2\n$$\nand $$y$$ here");
  expect(displayMath("1. a\n   $$x$$")).toBe("1. a\n   $$\n   x\n   $$");
  const code = "```tex\n$$x$$\n```\n$$\ny\n$$";
  expect(displayMath(code)).toBe(code);
});

test("messages that follow themselves do not hang the page", () => {
  const { messages, ...rest } = chat("a", "Loop", 1, ["one", "two"]);
  const damaged = { ...rest, messages: [...messages, { ...messages[0]!, parentId: "a1" }] };
  expect(activePath(damaged).length <= 4).toBe(true);
  expect(reveal(damaged, "a1").id).toBe("a");
});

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
  const versions = { ...chats[0]!, messages: [...chats[0]!.messages, { ...chats[0]!.messages[1]!, id: "a2", parts: [{ type: "text", text: "Nine." }] }] } as Conversation;
  const hidden = searchConversations([versions], "seven")[0]!;
  expect(textOf(activePath(versions).at(-1)!)).toBe("Nine.");
  expect(textOf(activePath(reveal(versions, hidden.messageId!)).at(-1)!)).toBe("Seven minutes.");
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
  const transport = completionsClient({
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
  const transport = completionsClient({ baseUrl: "https://service.test/v1", fetch: async () => response, verify: async () => {} });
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
    { type: "reasoning", text: "想" }, { type: "text", text: "你好" }, { type: "finish", cut: "length" },
  ]);
});

test("the count of tokens is read, and warns before the model's limit; unknown stays unknown", async () => {
  expect(await read(streamed('data: {"choices":[],"usage":{"prompt_tokens":90,"completion_tokens":10}}\n\ndata: [DONE]\n\n')))
    .toEqual([{ type: "usage", usage: { input: 90, output: 10 } }, { type: "finish", cut: undefined }]);
  const model = { id: "m", name: "M", acceptsImages: false, contextLength: 200_000, maxOutput: 8_000 };
  const path = (input?: number) => {
    const [user, reply] = chat("a", "", 0, ["one", "two"]).messages as [Conversation["messages"][0], AssistantMessage];
    return [user, { ...reply, usage: input === undefined ? undefined : { input, output: 0 } }];
  };
  expect([nearlyFull(path(169_000), model), nearlyFull(path(171_000), model)]).toEqual([false, true]);
  expect([nearlyFull(path(), model), nearlyFull(path(171_000), { ...model, contextLength: undefined }), nearlyFull([], model)]).toEqual([false, false, false]);
  expect(httpError(400, '{"error":{"code":"context_length_exceeded","message":"x"}}').kind).toBe("contextTooLong");
});

test("used-up credit, a rate limit and a filtered or failed reply are told apart", async () => {
  expect(httpError(402, "").kind).toBe("quota");
  expect(httpError(429, '{"error":{"code":"insufficient_quota","message":"x"}}').kind).toBe("quota");
  expect(httpError(404, '{"error":{"code":"model_not_found","message":"x"}}').kind).toBe("modelUnavailable");
  expect(httpError(429, '{"error":{"code":"rate_limit_exceeded","message":"x"}}').kind).toBe("rateLimit");
  expect(await read(streamed('data: {"choices":[{"delta":{},"finish_reason":"content_filter"}]}\n\n'))).toEqual([{ type: "finish", cut: "filter" }]);
  await expect(read(streamed('data: {"choices":[{"delta":{},"finish_reason":"error"}]}\n\n'))).rejects.toMatchObject({ kind: "service" });
  await expect(read(streamed('data: {"error":{"code":"insufficient_quota","message":"x"}}\n\n'))).rejects.toMatchObject({ kind: "quota" });
});
