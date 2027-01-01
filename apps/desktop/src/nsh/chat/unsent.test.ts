import { signal } from "nsh";
import { expect, open, test } from "nsh/test";
import { KeyLost, sealedStorage } from "./engine/sealed";
import { type ChatStorage, type KeyValues, memoryStorage, memoryValues, plainStorage } from "./engine/storage";
import { append } from "./engine/tree";
import type { Kept, Sending } from "./engine/drafts";
import { decode, encode, encodeMessage } from "./engine/stored";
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
  const start = async (opened?: Promise<ChatStorage>, storage = memoryStorage(), lifetime = new AbortController(), onUnkept?: () => void) => {
    const unsent = createUnsent({
      engine, state, open: online, modelFor: () => "m", takes: () => true, onLeft: () => {}, onHeld: () => {}, storage, loaded: Promise.resolve(), signal: lifetime.signal,
      device: opened ?? Promise.resolve(sealedStorage(plainStorage(values), secret)), onUnkept,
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
  // The first window is closed. End the reply in the next window only.
  const later = await device(before);
  later.end();
  const second = await later.start(undefined, storage);
  expect([second.draft().text, second.waiting()]).toEqual(["", ["waits"]]);
  second.write("typed");
  await second.flush();
  const third = await (await device(later)).start(undefined, storage);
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
    const { draft, write, pending, flush } = await open();
    expect([draft().text, pending().map(({ text }) => text)]).toEqual(["typed", ["on its way"]]);
    write("typed more");
    answer();
    await settle();
    expect([draft().text, pending().map(({ missing }) => missing)]).toEqual(["typed more", arrived ? [] : [true]]);
    await flush();
    const next = await open();
    expect([next.draft().text, next.pending().map(({ text }) => text)]).toEqual(["typed more", arrived ? [] : ["on its way"]]);
  }
});

test("another wording of a message that never arrived can be taken back by itself", async () => {
  const first = await device();
  const before = first.state();
  const { write, sendDraft, edit, flush } = await first.start();
  write("one");
  sendDraft("m");
  first.reply("error", "over");
  await edit(first.state().conversations[0]!.messages[0]!.id, "two", "m");
  await flush();
  const again = await (await device({ ...first, state: () => before })).start();
  expect([again.draft().text, again.pending().map(({ text }) => text)]).toEqual(["", ["two"]]);
  const [message] = again.pending();
  if (!message) throw new Error("Missing edit");
  await again.takeBack(message.id);
  expect([again.draft().text, again.returned(), again.pending()]).toEqual(["two", {}, []]);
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
  expect([next.draft().text, next.draft().research, next.pending().map(({ text }) => text)]).toEqual(["Later", true, ["First", "Waiting"]]);
  again.reply("done", "over");
  next.sendDraft("m");
  expect(again.sent).toEqual(["Later (m) as a research"]);
});

const picture = { type: "image" as const, id: "pic", name: "pic.png", dataUrl: "data:image/png;base64,AA" };
const earlier: Sending = { chat: "chat", id: "before", text: "earlier", attachments: [] };
const unanswered = () => new Promise<undefined>(() => {});
const receipt = (id: string) => ({ chat: "chat", id, revision: 1, data: "" });

/** A device whose tabs take turns, as in a browser. */
function locked(disk = memoryStorage()): ChatStorage {
  const locks = new Map<string, Promise<void>>();
  return {
    ...disk,
    alone: (key, work) => {
      const done = (locks.get(key) ?? Promise.resolve()).then(work);
      locks.set(key, done.catch(() => {}));
      return done;
    },
  };
}

/** The version-one device format, before lookups were moved out of load(). */
async function saved(more: Partial<Kept> = {}, key = "new", disk = memoryStorage()) {
  const value: Kept = { text: "", attachments: [], queue: [], sending: [earlier], ...more };
  await disk.write({ chat: key, id: key, revision: 1, data: encode(value) });
  const read = async () => {
    const record = await disk.record(key, key);
    return record && decode<Kept>(record.data);
  };
  return { disk, read, opened: Promise.resolve(disk) };
}

test("opening a saved draft for reading changes no revision", async () => {
  const { disk, opened } = await saved({ text: "read", sending: [] });
  const reader = await (await device()).start(opened);
  await reader.flush();
  expect((await disk.record("new", "new"))?.revision).toBe(1);
});

test("one receipt in an idle window cannot erase another window's draft, queue or picture", async () => {
  const { disk, opened, read } = await saved();
  let answer = () => {};
  const a = await (await device()).start(opened, { ...memoryStorage(), record: (_chat, id) => new Promise((resolve) => { answer = () => resolve(receipt(id)); }) });
  const b = await (await device()).start(opened, { ...memoryStorage(), record: async (_chat, id) => receipt(id) });
  b.queueUp("queued");
  b.writeDraft((draft) => ({ ...draft, text: "typed", attachments: [picture] }));
  await b.flush();
  expect((await read())?.text).toBe("typed");
  answer();
  await settle();
  await a.flush();
  const after = await read();
  expect([after?.text, after?.queue[0]?.text, after?.sending, await disk.readBlob("new", "pic")]).toEqual(["typed", "queued", [], picture.dataUrl]);
});

test("a stale queue edit changes only its message", async () => {
  const { opened, read } = await saved({ sending: [], queue: [{ id: "q", model: "m", text: "q", attachments: [] }] });
  const a = await (await device()).start(opened);
  const b = await (await device()).start(opened);
  b.write("later");
  b.queueUp("second");
  b.write("new draft");
  await b.flush();
  a.changeQueued("q", "edited");
  await a.flush();
  const current = await read();
  expect([current?.text, current?.queue.map(({ text }) => text)]).toEqual(["new draft", ["edited", "second"]]);
});

test("close before opening merges the device before the first flush", async () => {
  const { disk, read } = await saved({ text: "old" });
  let open = () => {};
  const lifetime = new AbortController();
  const page = await (await device()).start(new Promise((resolve) => { open = () => resolve(disk); }), { ...memoryStorage(), record: unanswered }, lifetime);
  page.write("typed");
  lifetime.abort();
  const closing = page.flush();
  open();
  expect(await Promise.race([closing.then(() => "saved"), settle().then(() => "stalled")])).toBe("saved");
  const current = await read();
  expect([current?.text, current?.sending]).toEqual(["old\n\ntyped", [earlier]]);
});

test("a missing chat check cannot delay a local flush", async () => {
  const { opened, disk } = await saved({ text: "not shown", sending: [] }, "elsewhere");
  const page = await (await device()).start(opened, { ...memoryStorage(), gone: () => new Promise(() => {}) });
  page.write("independent");
  await Promise.race([page.flush(), settle()]);
  expect((await disk.record("new", "new"))?.data.includes("independent")).toBe(true);
});

test("a failed lookup stays separate from the next question and is retried on reconnect", async () => {
  const { opened, read } = await saved();
  const app = await device();
  app.online.set(false);
  let received = false;
  const page = await app.start(opened, { ...memoryStorage(), record: async (_chat, id) => {
    if (!received) throw new Error("Disconnected");
    return receipt(id);
  } });
  await page.flush();
  expect([(await read())?.sending, page.draft().text]).toEqual([[earlier], ""]);
  page.write("next question");
  received = true;
  app.online.set(true);
  await settle();
  await page.flush();
  expect((await read())?.sending).toEqual([]);
  page.sendDraft("m", "other");
  expect(app.sent).toEqual(["next question (m)"]);
});

test("a stalled lookup cannot hold a receipt for its neighbour", async () => {
  const { opened, read } = await saved({ sending: [earlier, { ...earlier, id: "other" }] });
  const page = await (await device()).start(opened, { ...memoryStorage(), record: async (_chat, id) => id === "other" ? receipt(id) : unanswered() });
  await Promise.race([page.flush(), settle()]);
  expect((await read())?.sending).toEqual([earlier]);
});

test("a failed write removing a sent picture leaves the previous record intact", async () => {
  const { disk, read } = await saved({ text: "previous", sending: [{ ...earlier, attachments: [{ ...picture, dataUrl: "" }] }] });
  await disk.writeBlob("new", "pic", picture.dataUrl);
  const page = await (await device()).start(Promise.resolve({ ...disk, write: async () => { throw new Error("Full"); } }), { ...memoryStorage(), record: async (_chat, id) => receipt(id) });
  await page.flush();
  expect([(await read())?.text, await disk.readBlob("new", "pic")]).toEqual(["previous", picture.dataUrl]);
});

test("deleting an original ends the edit while its receipt is outstanding", async () => {
  const { opened, read } = await saved({ sending: [{ ...earlier, edits: "original" }] });
  let answer = () => {};
  const page = await (await device()).start(opened, { ...memoryStorage(), record: async (_chat, id) => {
    if (id === earlier.id) await new Promise<void>((resolve) => { answer = resolve; });
    return undefined;
  } });
  const erased = page.erase(["original"]);
  answer();
  await erased;
  await settle();
  await page.flush();
  expect([await read(), page.draft().text, page.returned()]).toEqual([undefined, "", {}]);
});

test("deleting an original in an older window also removes an edit saved since it opened", async () => {
  const disk = memoryStorage();
  const old = await (await device()).start(Promise.resolve(disk));
  const { read } = await saved({ text: "keep", sending: [{ ...earlier, edits: "original" }] }, "chat", disk);
  await old.erase(["original"]);
  expect(await read()).toEqual({ text: "keep", attachments: [], sending: [], queue: [] });
});

test("an explicit Stop and Send releases a held draft just once", async () => {
  const { opened } = await saved({ sending: [], queue: [{ id: "h", model: "m", text: "held", attachments: [], held: true }] }, "chat");
  const app = await device();
  const page = await app.start(opened);
  page.write("one");
  page.sendDraft("m");
  page.sendQueued("h");
  await settle();
  expect(app.sent).toEqual(["one (m)", "held (m)"]);
  page.queueUp("three");
  app.reply("stopped", "over");
  await settle();
  expect(page.waiting()).toEqual(["three"]);
});

test("another window waits for the sender even before the request leaves", async () => {
  const disk = locked();
  const service = memoryStorage();
  const first = await (await device()).start(Promise.resolve(disk), service);
  first.write("question");
  first.sendDraft("m");
  await first.flush();
  const second = await (await device()).start(Promise.resolve(disk), service);
  const [message] = second.pending();
  if (!message) throw new Error("Missing question");
  expect(message.missing).toBe(undefined);
  await second.takeBack(message.id);
  expect(second.draft().text).toBe("");
  await service.write(receipt(message.id));
  first.noteStored(message.id);
  await settle();
  expect(second.pending()).toEqual([]);
});

test("a late receipt clears Not sent on reconnect or before Add to draft", async () => {
  for (const reconnect of [false, true]) {
    const { opened } = await saved();
    const app = await device();
    let delivered = false;
    const page = await app.start(opened, { ...memoryStorage(), record: async () => delivered ? receipt(earlier.id) : undefined });
    expect(page.pending()[0]?.missing).toBe(true);
    page.write("next");
    delivered = true;
    if (reconnect) {
      app.online.set(false);
      app.online.set(true);
      await settle();
    } else await page.takeBack(earlier.id);
    expect([page.draft().text, page.pending()]).toEqual(["next", []]);
  }
});

test("new words survive beside unreadable data and deleting elsewhere still works", async () => {
  for (const data of ["damaged", '{"version":2,"value":{}}']) {
    const disk = memoryStorage();
    await disk.write({ chat: "new", id: "new", revision: 1, data });
    const page = await (await device()).start(Promise.resolve(disk));
    page.writeDraft((draft) => ({ ...draft, text: "typed", attachments: [picture] }));
    await page.flush();
    const again = await (await device()).start(Promise.resolve(disk));
    expect([(await disk.record("new", "new"))?.data, again.draft().text, again.draft().attachments]).toEqual([data, "typed", [picture]]);
    await again.erase(["elsewhere"]);
  }
});

test("a broken seal leaves the original bytes intact and the next draft readable", async () => {
  const app = await device();
  const raw = "1 AAAAAAAA";
  await app.values.setItem("new/new", raw);
  const page = await app.start();
  page.write("typed");
  await page.flush();
  const again = await (await device(app)).start();
  expect([await app.values.getItem("new/new"), again.draft().text]).toEqual([raw, "typed"]);
});

test("if recovery storage fails the user is told when the first save fails", async () => {
  const { disk } = await saved();
  await disk.write({ chat: "new", id: "new", revision: 2, data: "damaged" });
  let warned = false;
  const full = { ...disk, write: async () => { throw new Error("Full"); } };
  const page = await (await device()).start(Promise.resolve(full), memoryStorage(), new AbortController(), () => { warned = true; });
  page.write("typed");
  await page.flush();
  expect([warned, page.lasting(), page.draft().text, (await disk.record("new", "new"))?.data]).toEqual([true, false, "typed", "damaged"]);
});

test("editing a queue entry another window removed preserves the new words as a held draft", async () => {
  const { opened } = await saved({ sending: [], queue: [{ id: "q", text: "old", attachments: [], model: "m" }] });
  const left = await (await device()).start(opened);
  const right = await (await device()).start(opened);
  left.removeQueued("q");
  await left.flush();
  right.changeQueued("q", "better");
  await right.flush();
  const [held] = right.queue();
  if (!held || !held.held || held.id === "q") throw new Error("Missing recovered queue entry");
  right.changeQueued(held.id, "best");
  await right.flush();
  const again = await (await device()).start(opened);
  expect(again.queue().map(({ id, text, held }) => [id, text, held])).toEqual([[held.id, "best", true]]);
});

test("a missing picture does not turn the same draft into a competing one", async () => {
  const { opened } = await saved({ sending: [], text: "with", attachments: [{ ...picture, dataUrl: "" }] });
  const page = await (await device()).start(opened);
  page.write("with more");
  await page.flush();
  const again = await (await device()).start(opened);
  expect([again.draft().text, again.waiting()]).toEqual(["with more", []]);
});

test("a first question from a deleted chat stays off the new chat page", async () => {
  const { opened } = await saved({ sending: [{ ...earlier, chat: "deleted" }] });
  const page = await (await device()).start(opened, {
    ...memoryStorage(), removed: async () => ({ chats: [{ chat: "deleted", at: 1 }], messages: [], evicted: false }),
  });
  expect(page.pending()).toEqual([]);
});

test("an edit follows a held draft that its writer moved to the queue", async () => {
  const opened = Promise.resolve(memoryStorage());
  const writer = await (await device()).start(opened);
  const other = await (await device()).start(opened);
  writer.write("first");
  await writer.flush();
  other.write("second");
  await other.flush();
  const editor = await (await device()).start(opened);
  const [held] = editor.queue();
  if (!held) throw new Error("Missing competing draft");
  writer.enqueueDraft("m");
  await writer.flush();
  editor.changeQueued(held.id, "changed");
  await editor.flush();
  const again = await (await device()).start(opened);
  expect([again.draft().text, again.waiting()]).toEqual(["second", ["changed"]]);
  // So does its removal, by a window that still shows the copy.
  again.queueUp("third");
  await again.flush();
  const copy = await (await device()).start(opened);
  copy.write("fourth");
  await copy.flush();
  again.write("fifth");
  await again.flush();
  const remover = await (await device()).start(opened);
  copy.enqueueDraft("m");
  await copy.flush();
  remover.removeQueued(remover.queue().at(-1)!.id);
  await remover.flush();
  expect((await (await device()).start(opened)).waiting()).toEqual(["changed", "third"]);
});

test("a held message does not go by itself when the reply ends", async () => {
  const { opened } = await saved({ sending: [], queue: [{ id: "h", model: "m", text: "held", attachments: [], held: true }] }, "chat");
  const app = await device();
  const page = await app.start(opened);
  page.write("one");
  page.sendDraft("m");
  await settle();
  app.end();
  await settle();
  expect([app.sent, page.waiting()]).toEqual([["one (m)"], ["held"]]);
});

test("another window waits for the sender of a queued message", async () => {
  const disk = locked();
  const first = await (await device()).start(Promise.resolve(disk));
  first.queueUp("question");
  first.sendQueued();
  await settle();
  const second = await (await device()).start(Promise.resolve(disk));
  expect(second.pending().map(({ text, missing }) => [text, missing])).toEqual([["question", undefined]]);
});

test("an edit on its way in one window is offered in another only once its sender has closed", async () => {
  const disk = locked();
  const service = memoryStorage();
  const original: Message = { role: "user", id: "m1", parentId: null, createdAt: 0, parts: [{ type: "text", text: "one" }] };
  await service.write({ chat: "chat", id: "m1", revision: 1, data: encodeMessage(original) });
  const lifetime = new AbortController();
  const sender = await device();
  sender.add(original);
  const first = await sender.start(Promise.resolve(disk), service, lifetime);
  await first.edit("m1", "two", "m");
  const other = await device();
  other.add(original);
  const second = await other.start(Promise.resolve(disk), service);
  expect([second.returned(), second.pending().map(({ text }) => text)]).toEqual([{}, ["two"]]);
  lifetime.abort();
  await settle();
  expect(second.returned().m1?.text).toBe("two");
});

test("Add to draft stays when the service fails just then", async () => {
  const { opened } = await saved();
  let fails = false;
  const page = await (await device()).start(opened, { ...memoryStorage(), record: async () => { if (fails) throw new Error("No answer"); return undefined; } });
  fails = true;
  await page.takeBack(earlier.id);
  expect(page.pending().map(({ missing }) => missing)).toEqual([true]);
  fails = false;
  await page.takeBack(earlier.id);
  expect([page.pending(), page.draft().text]).toEqual([[], "earlier"]);
});

test("what was just typed is written as soon as the app is hidden", async () => {
  const app = await open("./demo/Drafts.tsx", { platform: "windows", width: 1280, height: 800, clock: {} });
  await app.waitFor("label:/^Encrypted\\. About this conversation/", { timeout: 20_000 });
  // The pause between two writes does not end.
  await app.clock!.pause();
  await app.type("label:Message", "Last words");
  const isKept = () => Object.entries(app.storage()).some(([key, value]) => key.startsWith("drafts.") && value.includes("Last words"));
  expect(isKept()).toBe(false);
  await app.setLifecycle("background");
  await app.waitUntil(isKept);
}, 60_000);
