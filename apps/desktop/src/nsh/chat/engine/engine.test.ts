import { expect, test } from "nsh/test";
import { sampleService } from "../demo/runs";
import { createChatEngine } from "./engine";
import { idleService, proof } from "./idle-service";
import { groupConversations, searchConversations, toJson, toMarkdown } from "./history";
import { displayMath } from "./markdown";
import { applyEvent, beginRun } from "./reply";
import { sseData } from "./sse";
import { type ChatStorage, type KeyValues, memoryStorage, memoryValues, plainStorage } from "./storage";
import { decode, encode, recordsOf } from "./stored";
import { activePath, reveal, textOf, versionsOf } from "./tree";
import { chatModels, contextOf } from "./wire";
import { ChatError, type AssistantMessage, type ChannelProof, type ChatTransport, type Conversation, type ReplyEvent, type RunEvent, type Turn } from "./types";

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

/**
 * A service whose runs the test writes event by event. It keeps them whoever is
 * reading, and stores the replies as the contract says.
 */

function scripted(verify: () => Promise<void> = async () => {}, chats: ChatStorage = memoryStorage()) {
  const runs: ReturnType<typeof newRun>[] = [];
  const cancelled: string[] = [];
  const failures: ChatError[] = [];
  /** Writes of a client to a reply that the service still writes. There must be none. */
  const refused: string[] = [];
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
    /** Resolves when the reply is stored. */
    let stored = Promise.resolve();
    const store = async () => {
      if (!turn.store) return;
      const { chat, reply: { id } } = turn.store;
      const record = await chats.record(chat, id);
      if (!record) return;
      const reply = events.reduce(applyEvent, decode<AssistantMessage>(record.data));
      await chats.write({ ...record, revision: record.revision + 1, data: encode(reply) });
    };
    return {
      turn, sent: turn.messages.map(textOf), events,
      /** Stores the reply so far, as the service does every few seconds. */
      save: store,
      get over() { return over; },
      get stored() { return stored; },
      push(...added: ReplyEvent[]) {
        for (const event of added) events.push({ cursor: events.length + 1, at: 1000 + events.length, event });
        changed();
      },
      end(state: "done" | "stopped" = "done") {
        if (over) return;
        over = true;
        events.push({ cursor: events.length + 1, at: 1000 + events.length, event: { type: "end", state } });
        stored = store().finally(changed);
      },
      /** Breaks the stream of whoever reads now; the run stays. */
      lose(error: Error = new ChatError("interrupted", "Lost.")) { changed(error); },
      async *read(after: number): AsyncGenerator<RunEvent> {
        for (let at = after; ;) {
          const next = change.promise;
          await stored;
          while (at < events.length) yield events[at++]!;
          if (over) return;
          await next;
        }
      },
    };
  }
  const known = (id: string) => runs.find(({ turn }) => turn.id === id);
  const transport = idleService({
    verify: async (_signal, report) => { await verify(); report(proof); },
    async start(turn) {
      const failure = failures.shift();
      if (failure && failure.kind !== "network") throw failure;
      const created = !known(turn.id) && !cancelled.includes(turn.id);
      if (created) {
        if (turn.store) {
          const { chat, records, reply: { id, parentId, createdAt, baseRevision } } = turn.store;
          const base = await chats.record(chat, id);
          if ((base?.revision ?? 0) !== baseRevision) throw new ChatError("conflict", "Changed.");
          for (const record of records) await chats.write(record);
          const reply: AssistantMessage = base ? decode(base.data)
            : { role: "assistant", id, parentId, createdAt, model: turn.model, status: "streaming", parts: [], responses: [], run: { id: "", cursor: 0, at: 0, state: "open" } };
          await chats.write({ chat, id, revision: baseRevision + 1, data: encode(beginRun(reply, { id: turn.id, startedAt: 1000 })) });
        }
        runs.push(newRun(turn));
      }
      if (failure) throw failure;
      return { startedAt: 1000, created };
    },
    follow(id, after) {
      const run = known(id);
      if (!run) throw new ChatError("notFound", "Unknown.");
      return run.read(after);
    },
    async cancel(id) {
      cancelled.push(id);
      known(id)?.end("stopped");
      await known(id)?.stored;
    },
    check: async ({ state }) => ({ state: state as "verified" | "failed" }),
  });
  /** The same chats, as a client may write them. */
  const storage: ChatStorage = {
    ...chats,
    async write(record) {
      const current = await chats.record(record.chat, record.id);
      const reply = current && record.chat !== record.id ? (JSON.parse(current.data).value as Partial<AssistantMessage>) : undefined;
      const run = reply?.run && known(reply.run.id);
      if (run && !run.over) {
        refused.push(record.id);
        throw new ChatError("busy", "The reply is still being written.");
      }
      return chats.write(record);
    },
  };
  return { transport, storage, chats, requests: runs, cancelled, failures, refused };
}

async function ready(options: { device?: KeyValues; client?: (storage: ChatStorage) => ChatStorage; silence?: number; verify?: () => Promise<void>; storage?: ChatStorage; service?: ReturnType<typeof scripted>; onReply?: (id: string, whole: boolean) => void } = {}) {
  const service = options.service ?? scripted(options.verify, options.storage);
  const { transport, requests, cancelled, failures } = service;
  const storage = options.client?.(service.storage) ?? service.storage;
  const engine = createChatEngine({ transport, storage, account: "account", device: options.device ?? memoryValues(), onChange: () => {}, onReply: options.onReply, retryDelay: () => 1, silence: options.silence });
  await Promise.all([engine.verify(), engine.load()]);
  const conversation = () => engine.state().conversations.find(({ id }) => id === engine.state().selectedId)!;
  const messages = () => activePath(conversation());
  return {
    engine, service, requests, cancelled, failures, storage, conversation, messages,
    last: () => messages().at(-1) as AssistantMessage,
    texts: () => messages().map(textOf),
    answer: async (text: string, truncated = false) => {
      requests.at(-1)!.push({ type: "text", text }, { type: "finish", truncated });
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
  await settle();
  expect(requests.length).toBe(1);
});

test("the channel opens only when this device made every check, and shows none after it lost its proof", async () => {
  const service = scripted();
  let found: ChannelProof = { ...proof, checks: proof.checks.slice(0, 2) };
  service.transport.verify = async (_signal, report) => report(found);
  const { engine, requests } = await ready({ service });
  expect(engine.state().channel.state).toBe("failed");
  expect(engine.send({ text: "secret" }, "m")).toBe(false);
  found = { ...proof, checks: proof.checks.map((check) => ({ ...check, passed: check.id !== "release" })) };
  await engine.verify();
  expect(engine.state().channel.state).toBe("failed");
  found = proof;
  await engine.verify();
  expect(engine.state().channel).toEqual({ state: "verified", proof });
  engine.send({ text: "Hi" }, "m");
  await settle();
  requests[0]!.lose(new ChatError("verification", "The key changed."));
  await settle();
  expect(engine.state().channel).toEqual({ state: "failed", detail: "The key changed.", proof: undefined });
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
  requests[0]!.push({ type: "finish", truncated: false });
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
  await settle();
  requests[0]!.push({ type: "text", text: "Hel" });
  await settle();
  engine.stop();
  requests[0]!.push({ type: "text", text: "lo" });
  await settle();
  expect([textOf(last()), last().status, last().verification]).toEqual(["Hel", "stopped", undefined]);
  expect(cancelled).toEqual([requests[0]!.turn.id]);
});

test("a lost stream is not a stop: the reply goes on where it was", async () => {
  const { engine, requests, cancelled, last } = await ready();
  engine.send({ text: "one" }, "m");
  await settle();
  requests[0]!.push({ type: "text", text: "Once " });
  await settle();
  requests[0]!.lose();
  requests[0]!.push({ type: "text", text: "upon" });
  expect(last().status).toBe("streaming");
  await settle();
  await settle();
  requests[0]!.push({ type: "finish", truncated: false });
  requests[0]!.end();
  await settle();
  expect([textOf(last()), last().status, requests.length, cancelled]).toEqual(["Once upon", "done", 1, []]);
  expect(engine.state().reconnecting).toEqual([]);
});

test("a reload in the middle of a reply goes on with it; both events and text arrive once", async () => {
  const before = await ready();
  before.engine.send({ text: "one" }, "m");
  await settle();
  before.requests[0]!.push({ type: "text", text: "Once " });
  await settle();
  // Saves the text so far together with its place in the run.
  before.engine.pin(before.conversation().id, true);
  await before.engine.saved();
  before.engine.dispose();
  await settle();

  const after = await ready({ service: before.service });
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
  await settle();
  const { id } = before.conversation();
  await before.engine.saved();
  before.engine.dispose();
  await before.answer("Done.");

  const after = await ready({ service: before.service });
  await settle();
  const chat = () => after.engine.state().conversations.find((conversation) => conversation.id === id)!;
  expect([chat().unread, chat().title, textOf(chat().messages[1]!)]).toEqual([true, "A short title", "Done."]);
  after.engine.select(id);
  expect(chat().unread).toBe(undefined);
  await after.engine.saved();
  expect((await ready({ service: before.service })).engine.state().conversations.some(({ unread }) => unread)).toBe(false);
});

test("the end of a reply is told once, but not of one that the user stopped", async () => {
  const told: unknown[] = [];
  const chat = await ready({ onReply: (...reply) => told.push(reply) });
  const { id } = chat.conversation();
  chat.engine.send({ text: "one" }, "m");
  await settle();
  await chat.answer("Done.");
  expect(told).toEqual([[id, true]]);
  chat.engine.send({ text: "two" }, "m");
  await settle();
  chat.engine.stop();
  await settle();
  expect(told.length).toBe(1);
});

test("a stop in one view ends the reply in the other", async () => {
  const first = await ready();
  first.engine.send({ text: "one" }, "m");
  await settle();
  first.requests[0]!.push({ type: "text", text: "Hel" });
  await settle();
  await first.engine.saved();
  const second = await ready({ service: first.service });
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
  await settle();
  const run = requests[0]!;
  run.push({ type: "text", text: "a" }, { type: "text", text: "b" });
  await settle();
  // The service repeats itself after the stream was lost.
  run.read = async function* () { yield* run.events; };
  run.lose();
  run.push({ type: "text", text: "c" }, { type: "finish", truncated: false }, { type: "end", state: "done" });
  await settle();
  await settle();
  expect([textOf(last()), last().status, last().run.state]).toEqual(["abc", "done", "over"]);
});

test("a start whose answer is lost is looked up, never run twice", async () => {
  const { engine, requests, failures, last, answer } = await ready();
  failures.push(new ChatError("network", "No answer."));
  engine.send({ text: "one" }, "m");
  await settle();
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
  await settle();
  requests[0]!.push({ type: "text", text: "Here." }, { type: "finish", truncated: false });
  requests[0]!.end();
  await new Promise((resolve) => setTimeout(resolve, 55));
  expect([opened, closed]).toEqual([1, 0]);
  await new Promise((resolve) => setTimeout(resolve, 80));
  expect([opened, textOf(last()), last().status, requests.length]).toEqual([2, "Here.", "done", 1]);
});

test("a run the service no longer knows is interrupted, not stopped, and can go on", async () => {
  const before = await ready();
  before.engine.send({ text: "one" }, "m");
  await settle();
  before.requests[0]!.push({ type: "text", text: "Once" });
  await settle();
  before.engine.pin(before.conversation().id, true);
  await before.engine.saved();
  await before.requests[0]!.save();
  before.engine.dispose();

  const after = await ready({ storage: before.service.chats });
  await settle();
  after.engine.select(before.conversation().id);
  expect([after.last().status, after.requests.length]).toEqual(["interrupted", 0]);
  after.engine.resume(after.last().id);
  await settle();
  expect([after.requests[0]!.turn.resume, after.requests[0]!.sent]).toEqual([true, ["one", "Once"]]);
  await after.answer(" more");
  expect([after.texts(), after.last().status]).toEqual([["one", "Once more"], "done"]);
});

test("a reply can be asked for again with a wish: the model reads the earlier one, which stays a version", async () => {
  const { engine, requests, failures, answer, texts, last, conversation } = await ready();
  engine.send({ text: "one" }, "m");
  await settle();
  await answer("A long answer");
  engine.retry(last().id, "other", "Shorter.");
  await settle();
  const { turn, sent } = requests[1]!;
  expect([sent, turn.wish, turn.model, turn.title]).toEqual([["one", "A long answer"], "Shorter.", "other", undefined]);
  const context = contextOf(turn);
  expect([context.length, context.at(-1)!.role, String(context.at(-1)!.content).includes("Shorter.")]).toEqual([3, "user", true]);
  await answer("Short");
  expect([texts(), versionsOf(conversation(), last()).map(textOf)]).toEqual([["one", "Short"], ["A long answer", "Short"]]);

  // The wish is not a message of the chat, and a refused one is asked for once more in the same way.
  failures.push(new ChatError("rateLimit", "Wait."));
  engine.retry(last().id, "m", "In French.");
  await settle();
  expect(last().status).toBe("error");
  engine.retry(last().id, "m");
  await settle();
  expect([requests[2]!.sent, requests[2]!.turn.wish]).toEqual([["one", "Short"], "In French."]);
  await answer("Court");
  engine.send({ text: "two" }, "m");
  await settle();
  expect([requests[3]!.sent, requests[3]!.turn.wish]).toEqual([["one", "Court", "two"], undefined]);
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
  expect([last().status, last().run.state]).toEqual(["streaming", "cancelling"]);
  expect(engine.send({ text: "two" }, "m")).toBe(false);
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect([tries, last().run.state, requests.length]).toEqual([3, "over", 1]);
});

test("the sample service goes on by the clock, for every tab", async () => {
  let now = 0;
  const storage = memoryValues();
  const chats = memoryStorage();
  const tab = () => sampleService({ state: () => "normal", models: () => [], storage, chats, now: () => now, pace: 1 });
  const { signal } = new AbortController();
  const turn: Turn = { id: "r", model: "m", title: true, store: { chat: "c", reply: { id: "a", parentId: "u", createdAt: 0, baseRevision: 0 }, records: [], deleteAt: null }, messages: [{ role: "user", id: "u", parentId: null, createdAt: 0, parts: [{ type: "text", text: "Hi" }] }] };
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
  const stored = decode<AssistantMessage>((await chats.record("c", "a"))!.data);
  expect([stored.status, stored.run.state, stored.parts]).toEqual(["stopped", "over", (back[0]!.event as { parts: unknown }).parts]);
  // A stop that comes before the start wins.
  await first.cancel("s");
  expect(await first.start({ ...turn, id: "s" }, signal)).toEqual({ startedAt: now, created: false });
  // A tab that had read past the moment of the stop still hears of it.
  expect((await events(first, back[0]!.cursor + 3)).map(({ event }) => event)).toEqual([{ type: "end", state: "stopped" }]);
});

test("only the service writes a reply while its run goes on, and the stored one counts at the end", async () => {
  const { engine, service, requests, last } = await ready();
  engine.send({ text: "one" }, "m");
  await settle();
  const [run] = requests;
  expect(run!.turn.store!.records.length).toBe(2);
  expect((await service.chats.records([run!.turn.store!.chat])).length).toBe(3);
  run!.push({ type: "text", text: "Half" });
  await settle();
  engine.pin(engine.state().selectedId, true);
  await engine.saved();
  // This device misses the rest of the text and gets the end alone.
  const { events } = run!;
  run!.read = async function* () { await run!.stored; yield events.at(-1)!; };
  events.push({ cursor: 2, at: 1, event: { type: "text", text: " and half" } }, { cursor: 3, at: 2, event: { type: "finish", truncated: true } });
  run!.lose();
  run!.end();
  await settle();
  await settle();
  await engine.saved();
  expect([textOf(last()), last().status, last().truncated, service.refused, engine.state().history.unsaved]).toEqual(["Half and half", "done", true, [], undefined]);
});

test("a stop made offline outlives a restart, and is forgotten once the run ended", async () => {
  const device = memoryValues();
  const before = await ready({ device });
  before.engine.send({ text: "one" }, "m");
  await settle();
  const [run] = before.requests;
  run!.push({ type: "text", text: "Once" });
  await settle();
  const { cancel } = before.service.transport;
  before.service.transport.cancel = async () => { throw new ChatError("network", "Offline."); };
  before.engine.stop();
  await settle();
  before.engine.dispose();
  run!.push({ type: "text", text: " upon" });
  expect(await device.keys()).toEqual([`chat.stop.account.${run!.turn.id}`]);

  const after = await ready({ device, service: before.service });
  after.engine.select(before.conversation().id);
  await settle();
  expect([after.last().status, after.last().run.state, before.cancelled]).toEqual(["streaming", "cancelling", []]);
  before.service.transport.cancel = cancel;
  after.engine.reconnect();
  await settle();
  await after.engine.saved();
  expect([textOf(after.last()), after.last().status, after.last().run.state]).toEqual(["Once upon", "stopped", "over"]);
  expect([await device.keys(), after.service.refused]).toEqual([[], []]);
});

test("a message stopped before the service took it is kept, and never sent", async () => {
  const service = scripted();
  const { start } = service.transport;
  let sent: (() => Promise<unknown>) | undefined;
  service.transport.start = (turn, signal) => new Promise((_resolve, reject) => {
    sent = () => start(turn, signal);
    signal.addEventListener("abort", () => reject(new Error("Aborted.")));
  });
  const { engine, last, conversation } = await ready({ service });
  engine.send({ text: "one" }, "m");
  await settle();
  engine.stop();
  await settle();
  await engine.saved();
  // The request was under way after all.
  expect(await sent!()).toMatchObject({ created: false });
  expect([last().status, last().run.state, service.requests.length]).toEqual(["stopped", "over", 0]);
  expect((await service.chats.records([conversation().id])).length).toBe(3);
});

test("a reply that went on on another device is followed, not overwritten", async () => {
  const first = await ready();
  first.engine.send({ text: "one" }, "m");
  await settle();
  await first.answer("Once", true);
  await first.engine.saved();
  const second = await ready({ service: first.service });
  second.engine.select(first.conversation().id);
  await settle();
  second.engine.resume(second.last().id);
  await settle();
  first.engine.resume(first.last().id);
  await settle();
  expect(first.requests.length).toBe(2);
  await second.answer(" upon a time.");
  await settle();
  for (const view of [first, second]) expect([view.texts(), view.last().status, view.last().responses.length]).toEqual([["one", "Once upon a time."], "done", 2]);
  expect(first.service.refused).toEqual([]);
});

test("a refused Continue leaves the reply as it was, ready to go on", async () => {
  const { engine, service, last, answer, failures, conversation } = await ready();
  engine.send({ text: "one" }, "m");
  await settle();
  await answer("Once", true);
  failures.push(new ChatError("quota", "Used up."));
  engine.resume(last().id);
  await settle();
  expect([textOf(last()), last().status, last().truncated, last().error?.kind]).toEqual(["Once", "done", true, "quota"]);
  await engine.saved();
  expect(decode<AssistantMessage>((await service.chats.record(conversation().id, last().id))!.data).error).toBe(undefined);
  engine.resume(last().id);
  await settle();
  await answer(" upon");
  expect([textOf(last()), last().error]).toEqual(["Once upon", undefined]);
});

test("a crowded service is asked again after the time it names, and the count of a temporary reply comes with its end", async () => {
  const { engine, requests, last } = await ready();
  engine.create({ temporary: true });
  engine.send({ text: "Hi" }, "m");
  await settle();
  const [run] = requests;
  run!.push({ type: "text", text: "Hel" });
  await settle();
  run!.lose(new ChatError("rateLimit", "Too many readers.", 60));
  run!.push({ type: "text", text: "lo" }, { type: "finish", truncated: false, reason: "content_filter" });
  await settle();
  await settle();
  expect(textOf(last())).toBe("Hel");
  await new Promise((resolve) => setTimeout(resolve, 80));
  expect(textOf(last())).toBe("Hello");
  run!.push({ type: "end", state: "done", usage: { inputTokens: 12, outputTokens: 7 } });
  await settle();
  expect(last().status).toBe("done");
  expect(last().finishReason).toBe("content_filter");
  expect(last().responses[0]!.usage).toEqual({ inputTokens: 12, outputTokens: 7 });
});

test("a temporary reply whose text is gone is interrupted, not complete", async () => {
  const { engine, requests, last } = await ready();
  engine.create({ temporary: true });
  engine.send({ text: "one" }, "m");
  await settle();
  requests[0]!.push({ type: "text", text: "Half" });
  await settle();
  requests[0]!.end();
  await settle();
  expect([textOf(last()), last().status]).toEqual(["Half", "interrupted"]);
});

test("what the service has written so far replaces what the client holds", async () => {
  const { engine, requests, last } = await ready();
  engine.send({ text: "one" }, "m");
  await settle();
  requests[0]!.push({ type: "text", text: "On" });
  requests[0]!.push({ type: "snapshot", parts: [{ type: "reasoning", text: "Hm.", ms: 900 }, { type: "text", text: "Once" }], responses: [{ runId: requests[0]!.turn.id, model: "m" }] }, { type: "text", text: " upon" });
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
  await settle();
  await first.answer("1");
  await first.engine.saved();
  const { id } = first.conversation();
  const second = await ready({ service: first.service });
  second.engine.select(id);
  await settle();
  first.engine.rename(id, "Mine");
  second.engine.pin(id, true);
  first.engine.send({ text: "two" }, "m");
  await settle();
  second.engine.send({ text: "zwei" }, "m");
  await settle();
  await Promise.all([first.engine.saved(), second.engine.saved()]);
  const third = await ready({ service: first.service });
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
  await settle();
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
  await settle();
  await answer("first");
  engine.send({ text: "two" }, "m");
  await settle();
  await answer("second");
  expect(requests[1]!.sent).toEqual(["one", "first", "two"]);
  engine.retry(last().id, "m");
  await settle();
  expect(requests[2]!.sent).toEqual(["one", "first", "two"]);
  await answer("again");
  expect(texts()).toEqual(["one", "first", "two", "again"]);
  expect(versionsOf(conversation(), last()).map(textOf)).toEqual(["second", "again"]);
  engine.switchVersion(last().id, -1);
  expect(texts()).toEqual(["one", "first", "two", "second"]);

  engine.edit(messages()[0]!.id, "changed", "m");

  await settle();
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
  await settle();
  await answer("Once upon", true);
  expect(last().truncated).toBe(true);
  engine.resume(last().id);
  await settle();
  expect([requests[1]!.turn.resume, requests[1]!.sent]).toEqual([true, ["one", "Once upon"]]);
  await answer(" a time.");
  expect(texts()).toEqual(["one", "Once upon a time."]);
  expect(last().truncated).toBe(undefined);
});

test("a reply written by several runs is only as proven as its weakest one", async () => {
  const { engine, requests, last } = await ready();
  const finish = async (state: "verified" | "failed", truncated: boolean) => {
    requests.at(-1)!.push({ type: "text", text: "x" }, { type: "finish", truncated }, { type: "receipt", receipt: { state } });
    requests.at(-1)!.end();
    await settle();
  };
  engine.send({ text: "one" }, "m");
  await settle();
  await finish("failed", true);
  engine.resume(last().id);
  await settle();
  expect(last().verification?.state).toBe("failed");
  await finish("verified", false);
  expect([last().verification?.state, last().responses.length]).toEqual(["failed", 2]);

  engine.retry(last().id, "m");

  await settle();
  await finish("verified", true);
  expect(last().verification?.state).toBe("verified");
  engine.resume(last().id);
  await settle();
  expect(last().verification?.state).toBe("verifying");
  engine.stop();
  expect(last().verification).toBe(undefined);
});

test("a reply keeps streaming into its conversation while another is open", async () => {
  const { engine, requests, messages, texts } = await ready();
  engine.send({ text: "one" }, "m");
  await settle();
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
  await settle();
  expect(conversation().title).toBe("What is dew?");
  await answer("Water.");
  expect(conversation().title).toBe("A short title");
  engine.create();
  engine.send({ text: "two" }, "m");
  await settle();
  engine.rename(conversation().id, " Mine ");
  await answer("2");
  expect(conversation().title).toBe("Mine");
  engine.send({ text: "three" }, "m");
  await settle();
  expect(requests.map(({ turn }) => turn.title)).toEqual([true, true, undefined]);
});

test("a temporary chat never reaches storage, gets no title, and is gone once left", async () => {
  const written: string[] = [];
  const memory = memoryStorage();
  const { engine, requests, cancelled, conversation, answer } = await ready({
    storage: { ...memory, write: (record) => { written.push(record.data); return memory.write(record); } },
  });
  engine.create({ temporary: true });
  engine.send({ text: "between us" }, "m");
  await settle();
  await answer("sure");
  engine.rename(conversation().id, "x");
  engine.pin(conversation().id, true);
  const { id } = conversation();
  engine.send({ text: "and this" }, "m");
  await settle();
  expect(toJson(engine.state().conversations, [], engine.state().settings, 0)).not.toContain("between us");
  engine.create();
  await engine.saved();
  expect(written).toEqual([]);
  expect(requests.map(({ turn }) => [!turn.store, turn.title])).toEqual([[true, undefined], [true, undefined]]);
  // Leaving also ends what was still being written.
  expect(cancelled).toEqual([requests[1]!.turn.id]);
  expect(engine.state().conversations.some((chat) => chat.id === id)).toBe(false);
});

test("chats and instructions come back after a restart; deleted ones do not", async () => {
  const storage = memoryStorage();
  const before = await ready({ storage });
  before.engine.setInstructions("Answer in French.");
  before.engine.send({ text: "keep" }, "m");
  await settle();
  await before.answer("kept");
  before.engine.create();
  before.engine.send({ text: "drop" }, "m");
  await settle();
  before.engine.remove(before.conversation().id);
  await before.engine.saved();

  const after = await ready({ storage });
  await after.engine.readAll();
  const saved = after.engine.state().conversations.filter(({ messages }) => messages.length);
  expect(saved.map((chat) => textOf(chat.messages[0]!))).toEqual(["keep"]);
  after.engine.send({ text: "hi" }, "m");
  await settle();
  expect(after.requests[0]!.turn.instructions).toBe("Answer in French.");
  after.engine.removeAll();
  await after.engine.saved();
  expect((await storage.heads()).map(({ id }) => id)).toEqual(["account"]);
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
  expect(await storage.records(["a"])).toEqual([newer]);
  expect((await storage.records(["b"])).find(({ id }) => id === "b1")!.data).toBe(newer.data);
});

test("a chat that could not be saved stays marked until it is", async () => {
  const memory = memoryStorage();
  let refuse = "";
  const { engine, answer, conversation } = await ready({
    storage: memory,
    client: (storage) => ({ ...storage, write: async (record) => { if (record.chat === refuse) throw new Error("Full."); return storage.write(record); } }),
  });
  engine.send({ text: "one" }, "m");
  await settle();
  refuse = conversation().id;
  await answer("1");
  await engine.saved();
  expect(engine.state().history.unsaved).toBe(true);
  engine.create();
  engine.send({ text: "two" }, "m");
  await settle();
  await answer("2");
  await engine.saved();
  expect(engine.state().history.unsaved).toBe(true);
  const failed = refuse;
  refuse = "";
  engine.pin(failed, true);
  await engine.saved();
  expect([engine.state().history.unsaved, (await memory.records([failed])).length]).toEqual([undefined, 3]);
});

function chat(id: string, title: string, updatedAt: number, texts: string[] = [], extra: Partial<Conversation> = {}): Conversation {
  return {
    id, title, createdAt: updatedAt, updatedAt, chosen: {}, ...extra,
    messages: texts.map((text, at) => ({
      id: `${id}${at}`, parentId: at ? `${id}${at - 1}` : null, createdAt: updatedAt, parts: [{ type: "text", text }],
      ...(at % 2 ? { role: "assistant", model: "m", status: "done", responses: [], run: { id: "", cursor: 0, at: 0, state: "over" } } : { role: "user" }),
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
  expect(groupConversations(chats, at(30, 9)).map(({ id, conversations }) => [id, conversations[0]!.id])).toEqual([
    ["pinned", "pinned"], ["today", "today"], ["yesterday", "yesterday"], ["week", "week"], ["older", "old"],
  ]);
});

test("an export holds the shown path as Markdown, and every version as JSON", async () => {
  const { engine, conversation, last, answer } = await ready();
  engine.send({ text: "Hi", attachments: [{ type: "file", id: "f", name: "notes.txt", mediaType: "text/plain", size: 3, text: "abc" }] }, "m");
  await settle();
  await answer("Hello");
  engine.retry(last().id, "m");
  await settle();
  await answer("Hello again");
  expect(toMarkdown(conversation(), { modelName: () => "Model", you: "You", attached: (name) => `Attached: ${name}` })).toBe("# A short title\n\n## You\n\n> Attached: notes.txt\n\nHi\n\n## Model\n\nHello again\n");
  const exported = JSON.parse(toJson(engine.state().conversations, [], engine.state().settings, 0));
  expect([exported.version, exported.conversations[0].messages.length]).toEqual([1, 3]);
});

test("a file is sent as its text, instructions first", () => {
  const [message] = chat("a", "", 0, ["Summarize"]).messages;
  const file = { type: "file", id: "f", name: "a.md", mediaType: "text/markdown", size: 5, text: "# Hey" } as const;
  expect(contextOf({ instructions: "Be brief.", messages: [{ ...message!, parts: [file, ...message!.parts] }] })).toEqual([
    { role: "system", content: "Be brief." },
    { role: "user", content: [{ type: "text", text: "File: a.md\n\n# Hey" }, { type: "text", text: "Summarize" }] },
  ]);
});

test("an event stream is read whatever its chunks and line ends", async () => {
  const bytes = new TextEncoder().encode(': comment\r\n\r\nid: 1\r\ndata: {"a":"想"}\r\n\r\ndata: one\ndata: two\n\n');
  // One byte at a time splits every character, line end and event.
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
      controller.close();
    },
  });
  const seen: (string | undefined)[] = [];
  for await (const data of sseData(body)) seen.push(data);
  expect(seen).toEqual([undefined, '{"a":"想"}', "one\ntwo"]);
});

test("the catalog's text models are listed with their limits", () => {
  expect(chatModels({ data: [
    { id: "a", name: "Maker: A", input_modalities: ["text", "image"], pricing: { prompt: "0.0000003", completion: "0.0000012" }, context_length: 100, max_output_length: 0, supported_features: ["tools"] },
    { id: "b", supported_endpoints: ["/v1/embeddings"] },
    { id: "c", name: "C", uncensored: true },
  ] })).toEqual([{ id: "a", name: "A", fullName: "A", maker: "Maker", description: undefined, uncensored: false, price: { input: 0.3, output: 1.2 }, acceptsImages: true, takesTools: true, contextLength: 100, maxOutput: undefined },
  { id: "c", name: "C", fullName: "C", maker: undefined, description: undefined, uncensored: true, price: undefined, acceptsImages: false, takesTools: false, contextLength: undefined, maxOutput: undefined }]);
});
