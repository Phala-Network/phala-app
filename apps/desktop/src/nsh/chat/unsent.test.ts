import { signal } from "nsh";
import { expect, test } from "nsh/test";
import { KeyLost, sealedStorage } from "./engine/sealed";
import { type ChatStorage, type KeyValues, memoryStorage, memoryValues, plainStorage } from "./engine/storage";
import { append } from "./engine/tree";
import { encodeMessage } from "./engine/stored";
import type { AssistantMessage, ChatState, Conversation, Message } from "./engine/types";
import { createUnsent } from "./unsent";

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

/** One chat whose replies the test ends as it likes, on a device that can be closed and opened. */
async function device(before?: { values: KeyValues; secret: CryptoKey; state: () => ChatState }) {
  const values = before?.values ?? memoryValues();
  const secret = before?.secret ?? await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const chat = (temporary = false): Conversation => ({ id: "chat", title: "", createdAt: 0, updatedAt: 0, messages: [], chosen: {}, ...(temporary && { temporary }) });
  const state = signal<ChatState>(before?.state() ?? {
    conversations: [chat()], projects: [], selectedId: "chat", reconnecting: [], channel: { state: "verifying" }, history: { state: "ready", unreadable: 0 }, settings: { instructions: "" },
  });
  const change = (update: (conversation: Conversation) => Conversation) => state.update((all) => ({ ...all, conversations: all.conversations.map(update) }));
  const add = (message: Message) => change((conversation) => append(conversation, message));
  const online = signal(true);
  const sent: string[] = [];
  const reply = (status: AssistantMessage["status"], run: AssistantMessage["run"]["state"], more: Partial<AssistantMessage> = {}) => change((conversation) => ({
    ...conversation, messages: conversation.messages.map((message, index, { length }) => index === length - 1 && message.role === "assistant"
      ? { ...message, status, run: { ...message.run, state: run }, ...more } : message),
  }));
  /** Whether the queue was known each time the engine was woken. */
  const woken: boolean[] = [];
  let waits = () => false;
  const refuses = signal(false);
  const engine = {
    state,
    send(draft: { text: string; id?: string; research?: true }, model: string) {
      const id = draft.id ?? crypto.randomUUID();
      const parentId = state().conversations[0]!.messages.at(-1)?.id ?? null;
      sent.push(`${draft.text} (${model})${draft.research ? " as a research" : ""}`);
      add({ role: "user", id, parentId, createdAt: 0, parts: [{ type: "text", text: draft.text }] });
      add({ role: "assistant", id: `${id}-reply`, parentId: id, createdAt: 0, model, status: "streaming", parts: [], responses: [], run: { id, cursor: 0, at: 0, state: "open" } });
      return true;
    },
    edit(messageId: string, { id = crypto.randomUUID(), text }: { id?: string; text: string }) {
      const original = state().conversations[0]!.messages.find((message) => message.id === messageId);
      if (original?.role !== "user" || refuses()) return false;
      sent.push(`${text} for ${messageId}`);
      add({ ...original, id, parts: [{ type: "text", text }] });
      return true;
    },
    stop: () => reply("stopped", "over"),
    reconnect: () => { woken.push(waits()); },
  };
  const start = async (opened?: Promise<ChatStorage>, storage = memoryStorage()) => {
    const unsent = createUnsent({
      engine, state, open: online, modelFor: () => "m", takes: () => true, onLeft: () => {}, onHeld: () => {}, storage, loaded: Promise.resolve(), signal: new AbortController().signal,
      device: opened ?? Promise.resolve(sealedStorage(plainStorage(values), secret)),
    });
    waits = () => unsent.waiting("chat");
    await settle();
    const write = (text: string) => unsent.writeDraft((draft) => ({ ...draft, text }));
    return {
      ...unsent, write,
      queueUp: (...texts: string[]) => texts.forEach((text) => { write(text); unsent.enqueueDraft("m"); }),
      waiting: () => unsent.queue().map(({ text }) => text),
    };
  };
  return { start, add, refuses, values, secret, state, sent, woken, reply, online, end: () => reply("done", "over"), temporary: () => change(() => chat(true)) };
}

test("each queued message goes when the reply before it is whole and the service is done with it", async () => {
  const { start, sent, reply, end } = await device();
  const { write, sendDraft, queueUp, waiting, hold, writing } = await start();
  write("one");
  sendDraft("m");
  queueUp("two", "three");
  expect([writing(), hold(), waiting()]).toEqual([true, undefined, ["two", "three"]]);
  reply("done", "open");
  await settle();
  expect(sent).toEqual(["one (m)"]);
  end();
  await settle();
  expect([sent, waiting()]).toEqual([["one (m)", "two (m)"], ["three"]]);
  end();
  await settle();
  expect([sent.length, waiting()]).toEqual([3, []]);
});

test("a reply that was stopped, failed or cut off holds the queue until the reader sends on", async () => {
  const cases = [["stopped", {}, "stopped"], ["error", {}, "failed"], ["done", { truncated: true }, "failed"]] as const;
  for (const [status, more, reason] of cases) {
    const { start, sent, reply } = await device();
    const { write, sendDraft, queueUp, waiting, hold, sendQueued } = await start();
    write("one");
    sendDraft("m");
    queueUp("two");
    reply(status, "over", more);
    await settle();
    expect([sent.length, waiting(), hold()]).toEqual([1, ["two"], reason]);
    sendQueued();
    await settle();
    expect([sent.length, waiting()]).toEqual([2, []]);
  }
});

test("what is written after Stop goes once the service has stopped, but not what waited before", async () => {
  const { start, sent, reply } = await device();
  const { write, sendDraft, queueUp, waiting, removeQueued, queue } = await start();
  write("one");
  sendDraft("m");
  reply("streaming", "cancelling");
  queueUp("two");
  await settle();
  expect([sent.length, waiting()]).toEqual([1, ["two"]]);
  reply("stopped", "over");
  await settle();
  expect([sent.at(-1), waiting()]).toEqual(["two (m)", []]);
  queueUp("three");
  reply("streaming", "cancelling");
  queueUp("four");
  reply("stopped", "over");
  await settle();
  expect([sent.length, waiting()]).toEqual([2, ["three", "four"]]);
  removeQueued(queue()[0]!.id);
  removeQueued(queue()[0]!.id);
  // What was written after Stop and taken back lets nothing go that is queued before the next Stop.
  write("five");
  sendDraft("m");
  reply("streaming", "cancelling");
  queueUp("six");
  removeQueued(queue()[0]!.id);
  reply("stopped", "over");
  write("seven");
  sendDraft("m");
  queueUp("eight");
  reply("stopped", "over");
  await settle();
  expect(waiting()).toEqual(["eight"]);
});

test("send now stops the reply and goes before the others; the one being edited waits", async () => {
  const { start, sent, end } = await device();
  const { write, sendDraft, queueUp, waiting, moveQueued, queue, sendQueued, editing, changeQueued } = await start();
  write("one");
  sendDraft("m");
  queueUp("two", "three", "four");
  moveQueued(queue()[2]!.id, -1);
  expect(waiting()).toEqual(["two", "four", "three"]);
  sendQueued(queue()[2]!.id);
  await settle();
  expect([sent.at(-1), waiting()]).toEqual(["three (m)", ["two", "four"]]);
  const { id } = queue()[0]!;
  editing.set(id);
  end();
  await settle();
  expect(sent.length).toBe(2);
  changeQueued(id, "two, better");
  editing.set(undefined);
  await settle();
  expect([sent.at(-1), waiting()]).toEqual(["two, better (m)", ["four"]]);
});

test("the queue survives closing the app, unreadable on the device, and waits when its reply ended meanwhile", async () => {
  const closed = await device();
  const { write, sendDraft, queueUp, flush } = await closed.start();
  write("one");
  sendDraft("m");
  queueUp("private words", "last");
  await flush();
  const { values, state } = closed;
  expect((await Promise.all((await values.keys()).map((key) => values.getItem(key)))).join().includes("private")).toBe(false);

  const running = await device(closed);
  const again = await running.start();
  expect([again.waiting(), again.hold()]).toEqual([["private words", "last"], undefined]);
  // It may have left the reply, as nobody was looking.
  expect(running.woken).toEqual([true]);
  running.end();
  await settle();
  expect(running.sent).toEqual(["private words (m)"]);

  const other = await device({ ...closed, state: () => ({ ...state(), conversations: state().conversations.map((chat) => ({
    ...chat, messages: chat.messages.map((message) => message.role === "assistant" ? { ...message, status: "done" as const, run: { ...message.run, state: "over" as const } } : message),
  })) }) });
  const later = await other.start();
  expect([later.waiting().at(-1), later.hold(), other.sent]).toEqual(["last", "closed", []]);
});

test("a message whose turn came while offline goes once the connection is back", async () => {
  const { start, sent, end, online } = await device();
  const { write, sendDraft, queueUp, waiting, hold } = await start();
  write("one");
  sendDraft("m");
  queueUp("two");
  online.set(false);
  end();
  await settle();
  expect([sent.length, waiting(), hold()]).toEqual([1, ["two"], undefined]);
  online.set(true);
  await settle();
  expect([sent.length, waiting()]).toEqual([2, []]);
});

test("the queue of a temporary chat is never written", async () => {
  const { start, values, temporary } = await device();
  temporary();
  const { write, sendDraft, queueUp, waiting, flush } = await start();
  write("one");
  sendDraft("m");
  queueUp("two");
  await flush();
  expect([waiting(), await values.keys()]).toEqual([["two"], []]);
});

test("after the key is gone, starting over keeps what was written meanwhile, and only when asked", async () => {
  const { start, sent } = await device();
  const values = memoryValues();
  let started = 0;
  const lost = new KeyLost(async () => { started += 1; return plainStorage(values); });
  const { write, sendDraft, queueUp, lasting, startOver, keepAgain, flush } = await start(Promise.reject(lost));
  write("one");
  sendDraft("m");
  queueUp("two");
  write("three");
  await flush();
  expect([lasting(), Boolean(startOver()), started, sent.length, await values.keys()]).toEqual([false, true, 0, 1, []]);
  await keepAgain();
  await flush();
  const [saved] = (await Promise.all((await values.keys()).map((key) => values.getItem(key)))).filter((value) => value?.includes("two"));
  expect([lasting(), startOver(), started, saved?.includes("three")]).toEqual([true, undefined, 1, true]);
});

test("what was written for a chat that the list does not show yet goes only when the service does not have it either", async () => {
  const closed = await device();
  const { write, sendDraft, flush } = await closed.start();
  write("one");
  sendDraft("m");
  closed.end();
  write("not sent");
  await flush();
  const [chat] = closed.state().conversations;
  for (const there of [true, false]) {
    const storage = memoryStorage();
    if (there) await storage.write({ chat: "chat", id: "chat", revision: 1, data: "" });
    const later = await device({ ...closed, state: () => ({ ...closed.state(), conversations: [{ ...chat!, id: "new", messages: [] }], selectedId: "new" }) });
    const { draft } = await later.start(undefined, storage);
    later.state.update((all) => ({ ...all, conversations: [chat!], selectedId: "chat" }));
    expect(draft().text).toBe(there ? "not sent" : "");
  }
});

test("an edit is noted before it goes, and comes back until it is stored, sent again or given up", async () => {
  const first = await device();
  const original: Message = { role: "user", id: "m1", parentId: null, createdAt: 0, parts: [{ type: "text", text: "one" }] };
  first.add(original);
  const before = first.state();
  const storage = memoryStorage();
  await storage.write({ chat: "chat", id: "m1", revision: 1, data: encodeMessage(original) });
  const { edit } = await first.start(undefined, storage);
  const going = edit("m1", "two", "m");
  expect(first.sent).toEqual([]);
  await going;
  expect(first.sent).toEqual(["two for m1"]);

  const texts = ({ returned }: { returned: () => Readonly<Record<string, { text: string }>> }) => Object.entries(returned()).map(([id, { text }]) => [id, text]);
  const reopen = async () => {
    const opened = await device({ ...first, state: () => before });
    return { ...opened, unsent: await opened.start(undefined, storage) };
  };
  await (await reopen()).unsent.flush();
  const again = await reopen();
  expect([texts(again.unsent), again.unsent.draft().text, again.sent, again.unsent.any()]).toEqual([[["m1", "two"]], "", [], true]);
  // The service took none just then: the wording is back in its place.
  again.refuses.set(true);
  again.unsent.endEdit("m1");
  await again.unsent.edit("m1", "three", "m");
  expect([texts(again.unsent), again.sent]).toEqual([[["m1", "three"]], []]);
  const last = await reopen();
  expect(texts(last.unsent)).toEqual([["m1", "three"]]);
  last.unsent.endEdit("m1");
  await last.unsent.flush();
  expect([texts((await reopen()).unsent), last.unsent.any()]).toEqual([[], false]);
});

test("what waits is back, and what is written is kept, before the service can be asked whether an earlier message arrived", async () => {
  const before = await device();
  const first = await before.start();
  first.write("arrived");
  first.sendDraft("m");
  first.queueUp("waits");
  await first.flush();
  const { id } = before.state().conversations[0]!.messages[0]!;
  // Like the service's storage while the connection is being proven: it answers only for what this device has.
  const storage = { ...memoryStorage(), record: () => new Promise<undefined>(() => {}) };
  await storage.write({ chat: "chat", id, revision: 1, data: encodeMessage(before.state().conversations[0]!.messages[0]!) });
  before.end();
  const second = await (await device(before)).start(undefined, storage);
  expect([second.draft().text, second.waiting()]).toEqual(["", ["waits"]]);
  second.write("typed");
  await second.flush();
  const third = await (await device(before)).start(undefined, storage);
  expect([third.draft().text, third.waiting()]).toEqual(["typed", ["waits"]]);
});

test("what is written is kept while nobody knows whether an earlier message arrived, and so is that message", async () => {
  for (const arrived of [true, false]) {
    const before = await device();
    const empty = before.state();
    const first = await before.start();
    first.write("on its way");
    first.sendDraft("m");
    await first.flush();
    // This device has no copy of it, and the service does not answer yet.
    let answer = () => {};
    const open = async () => (await device({ ...before, state: () => empty })).start(undefined, { ...memoryStorage(), record: (chat, id) => new Promise((resolve) => {
      answer = () => resolve(arrived ? { chat, id, revision: 1, data: "" } : undefined);
    }) });
    const closed = await open();
    closed.write("typed");
    await closed.flush();
    const { draft, write, any, flush } = await open();
    expect([draft().text, any()]).toEqual(["typed", true]);
    write("typed more");
    answer();
    await settle();
    const text = arrived ? "typed more" : "on its way\n\ntyped more";
    expect(draft().text).toBe(text);
    await flush();
    // Now it is settled, so no later start asks again.
    expect((await open()).draft().text).toBe(text);
  }
});

test("another wording of a message that never arrived takes its place in the draft", async () => {
  const first = await device();
  const before = first.state();
  const { write, sendDraft, edit, flush } = await first.start();
  write("one");
  sendDraft("m");
  first.reply("error", "over");
  await edit(first.state().conversations[0]!.messages[0]!.id, "two", "m");
  await flush();
  const again = await (await device({ ...first, state: () => before })).start();
  expect([again.draft().text, again.returned()]).toEqual(["two", {}]);
});

test("the wish for a research goes with its own message, also out of the queue and after the app was closed", async () => {
  const { start, sent, online, reply, values, secret, state } = await device();
  const unsent = await start();
  unsent.write("First");
  unsent.sendDraft("m");
  unsent.write("Waiting");
  unsent.enqueueDraft("m");
  unsent.writeDraft((draft) => ({ ...draft, text: "Later", research: true }));
  online.set(true);
  reply("done", "over");
  await settle();
  await settle();
  expect(sent).toEqual(["First (m)", "Waiting (m)"]);
  await unsent.flush();
  const again = await device({ values, secret, state });
  const next = await again.start();
  // The one before it was never stored, and came back into the field as well.
  expect([next.draft().text, next.draft().research]).toEqual(["Waiting\n\nLater", true]);
  again.reply("done", "over");
  next.sendDraft("m");
  expect(again.sent).toEqual(["Waiting\n\nLater (m) as a research"]);
});
