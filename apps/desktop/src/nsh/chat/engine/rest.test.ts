import { expect, test } from "nsh/test";
import { createChatEngine } from "./engine";
import { fakeService } from "./fake-service";
import { type HeadChange, memoryStorage, memoryValues } from "./storage";
import { activePath, textOf } from "./tree";
import { ChatError, type RunEvent } from "./types";

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

/** An engine, and what it asked the service for. */
async function opened(awaited?: () => boolean) {
  const storage = memoryStorage();
  const service = fakeService({ chats: storage });
  const asked = { changes: 0, delivered: 0, from: [] as number[] };
  /** Ends the question for changes that is open. */
  let tell = (_changes: HeadChange[]) => {};
  let published = 0;
  let written = 0;
  /** Comments of the stream. */
  let comment = () => {};
  const engine = createChatEngine({
    account: "account", device: memoryValues(), retryDelay: () => 1, awaited, onChange: () => { published++; },
    storage: {
      ...storage,
      write: (record) => { written++; return storage.write(record); },
      changes: () => { asked.changes++; return new Promise((resolve) => { tell = (changes) => resolve({ changes, heard: true }); }); },
      deliver: async () => { asked.delivered++; },
    },
    transport: {
      ...service.transport,
      async *follow(id, after, signal) {
        asked.from.push(after);
        const events = service.transport.follow(id, after, signal)[Symbol.asyncIterator]();
        let next = events.next();
        for (;;) {
          const item = await Promise.race([next, new Promise<"alive">((resolve) => { comment = () => resolve("alive"); })]);
          if (item === "alive") { yield item; continue; }
          if (item.done) return;
          yield item.value as RunEvent;
          next = events.next();
        }
      },
    },
  });
  await engine.verify();
  await engine.load();
  return {
    engine, service, asked, tell: (changes: HeadChange[]) => tell(changes), comment: () => comment(), counts: () => ({ published, written }),
    reply: () => { const last = activePath(engine.state().conversations[0]!).at(-1)!; return { text: textOf(last), over: last.role === "assistant" && last.run.state === "over" }; },
  };
}

test("nothing is asked for while nobody looks, and at once when somebody does", async () => {
  const { engine, asked, tell } = await opened();
  expect(asked.changes).toBe(1);
  engine.rest(true);
  // The question that was open may get its answer.
  tell([]);
  await settle();
  expect(asked.changes).toBe(1);
  engine.rest(false);
  await settle();
  expect(asked.changes).toBe(2);
  engine.dispose();
});

test("what waits for the service is sent once it is proven, and when the connection comes back", async () => {
  const { engine, asked } = await opened();
  expect(asked.delivered).toBe(1);
  engine.reconnect();
  expect(asked.delivered).toBe(2);
  engine.dispose();
});

test("a reply is left to the service while nobody looks, and read on from the same place", async () => {
  const { engine, service, asked, reply, comment } = await opened();
  engine.send({ text: "Hi" }, "m");
  await settle();
  const run = service.requests[0]!;
  run.push({ type: "text", text: "One" });
  await settle();
  engine.rest(true);
  comment();
  await settle();
  run.push({ type: "text", text: " two" });
  await settle();
  expect(reply()).toEqual({ text: "One", over: false });
  expect(engine.state().reconnecting).toEqual([]);
  expect(asked.from).toEqual([0]);
  engine.rest(false);
  await settle();
  expect(reply()).toEqual({ text: "One two", over: false });
  expect(asked.from).toEqual([0, 1]);
  // One that ended meanwhile ends here too.
  engine.rest(true);
  comment();
  await settle();
  run.end();
  await settle();
  expect(reply().over).toBe(false);
  engine.rest(false);
  await settle();
  expect(reply()).toEqual({ text: "One two", over: true });
  engine.dispose();
});

test("a reply that something waits for, or that the service does not store, is read to its end though nobody looks", async () => {
  for (const temporary of [false, true]) {
    const { engine, service, asked, reply, comment } = await opened(() => !temporary);
    if (temporary) engine.create({ temporary });
    engine.send({ text: "Hi" }, "m");
    await settle();
    engine.rest(true);
    comment();
    service.requests[0]!.push({ type: "text", text: "Yes" });
    service.requests[0]!.end();
    await settle();
    expect(reply()).toEqual({ text: "Yes", over: true });
    expect(asked.from).toEqual([0]);
    engine.dispose();
  }
});

test("a question that may be remembered is, though nobody looks", async () => {
  const { engine, service, reply, comment } = await opened();
  engine.setMemory({ remember: true });
  engine.send({ text: "I live in Lisbon." }, "m");
  await settle();
  engine.rest(true);
  comment();
  service.requests[0]!.push({ type: "text", text: "Yes" }, { type: "finish", truncated: false });
  service.requests[0]!.end();
  await settle();
  expect(reply()).toEqual({ text: "Yes", over: true });
  expect(service.requests.length).toBe(2);
  engine.dispose();
});

test("a message sent just before nobody looks is started all the same", async () => {
  const { engine, service, asked } = await opened();
  service.failures.push(new ChatError("network", "No answer."));
  engine.send({ text: "Hi" }, "m");
  engine.rest(true);
  await settle();
  expect(service.requests.length).toBe(1);
  expect(asked.from.length).toBe(1);
  engine.dispose();
});

test("the comments that fill up a stream change nothing and write nothing", async () => {
  const { engine, service, comment, counts } = await opened();
  engine.send({ text: "Hi" }, "m");
  await settle();
  service.requests[0]!.push({ type: "text", text: "One" });
  await settle();
  const before = counts();
  for (let count = 0; count < 20; count++) {
    comment();
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  expect(counts()).toEqual(before);
  engine.dispose();
});
