import { signal } from "nsh";
import { expect, open, test } from "nsh/test";
import { KeyLost, sealedStorage } from "./engine/sealed";
import { type ChatStorage, inTurns, type KeyValues, memoryStorage, memoryValues, plainStorage } from "./engine/storage";
import { append } from "./engine/tree";
import type { Unsent } from "./engine/drafts";
import { decode, encode, encodeMessage } from "./engine/stored";
import type { AssistantMessage, Attachment, ChatState, Conversation, Message } from "./engine/types";
import { createUnsent, type ErasedNews } from "./unsent";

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
  const start = async (opened?: Promise<ChatStorage>, storage = memoryStorage(), lifetime = new AbortController(), onUnkept?: () => void, tabs?: ErasedNews) => {
    const unsent = createUnsent({
      engine, state, open: online, modelFor: () => "m", takes: () => true, onLeft: () => {}, onHeld: () => {}, storage, loaded: Promise.resolve(), signal: lifetime.signal,
      device: opened ?? Promise.resolve(sealedStorage(plainStorage(values), secret)), onUnkept, tabs,
    });
    waits = () => unsent.waiting("chat");
    await settle();
    const write = (text: string) => unsent.writeDraft((draft) => ({ ...draft, text }));
    return {
      ...unsent, write, close: async () => { lifetime.abort(); await unsent.flush(); await settle(); },
      queueUp: (...texts: string[]) => texts.forEach((text) => { write(text); unsent.enqueueDraft("m"); }),
      waiting: () => unsent.queue().map(({ text }) => text),
    };
  };
  return { start, engine, add, refuses, values, secret, state, sent, woken, reply, online, end: () => reply("done", "over"), temporary: () => change(() => chat(true)) };
}

test("each queued message goes when the reply before it is whole and the service is done with it", async () => {
  const { start, sent, reply, end } = await device();
  const { write, sendDraft, queueUp, waiting, hold, writing } = await start();
  write("one");
  sendDraft("m");
  await settle();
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
    await settle();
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
  await settle();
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
  await settle();
  reply("streaming", "cancelling");
  queueUp("six");
  removeQueued(queue()[0]!.id);
  reply("stopped", "over");
  write("seven");
  sendDraft("m");
  await settle();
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
  await settle();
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
  await settle();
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
  await settle();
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
  await settle();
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
  await settle();
  queueUp("two");
  write("three");
  await flush();
  expect([lasting(), Boolean(startOver()), started, sent.length, await values.keys()]).toEqual([false, true, 0, 1, []]);
  await keepAgain();
  await flush();
  const kept = (await Promise.all((await values.keys()).map((key) => values.getItem(key)))).join();
  expect([lasting(), startOver(), started, kept.includes("two"), kept.includes("three")]).toEqual([true, undefined, 1, true, true]);
});

test("what was written for a chat that the list does not show yet goes only when the service does not have it either", async () => {
  const closed = await device();
  const { write, sendDraft, flush } = await closed.start();
  write("one");
  sendDraft("m");
  await settle();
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
  await settle();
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
    await settle();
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
  await settle();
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
  await settle();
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
  await settle();
  expect(again.sent).toEqual(["Later (m) as a research"]);
});

const picture = { type: "image" as const, id: "pic", name: "pic.png", dataUrl: "data:image/png;base64,AA" };
const earlier = { chat: "chat", id: "before", text: "earlier", attachments: [] as Attachment[], edits: undefined as string | undefined };
const unanswered = () => new Promise<undefined>(() => {});
const receipt = (id: string) => ({ chat: "chat", id, revision: 1, data: "" });

/** A device whose tabs take turns, as in a browser. */
const locked = (disk = memoryStorage()): ChatStorage => ({ ...disk, alone: inTurns() });

/** What the tabs of one device tell each other. */
function channel(): () => ErasedNews {
  const all: { notice: (news: readonly string[]) => void }[] = [];
  return () => {
    const own = { notice: (_news: readonly string[]) => {} };
    all.push(own);
    return { tell: (news) => all.forEach((one) => { if (one !== own) one.notice(news); }), hear: (notice) => { own.notice = notice; } };
  };
}
/** Something that the test ends when it likes. */
const gate = () => {
  let open = () => {};
  const passed = new Promise<void>((resolve) => { open = resolve; });
  return { passed, open };
};

/** What the versions before kept of one place. */
interface Before { text: string; attachments: readonly Attachment[]; research?: true; sending: readonly typeof earlier[]; queue: readonly { id: string; text: string; model: string; attachments: readonly Attachment[]; held?: true }[] }
/** A device with a place as 20f7b3c1 saved it, and what is on it now. */
async function saved(more: Partial<Before> = {}, key = "new", disk = locked()) {
  await disk.write({ chat: key, id: key, revision: 1, data: encode<Before>({ text: "", attachments: [], queue: [], sending: [earlier], ...more }) });
  return { disk, read: () => itemsOn(disk), opened: Promise.resolve(disk) };
}
const itemsOn = async (disk: ChatStorage) => {
  const items = (await disk.heads()).flatMap(({ chat, data }) => chat.startsWith("item-") ? [decode<Unsent>(data)] : []).sort((a, b) => a.order - b.order);
  const textsOf = (state: Unsent["state"]) => items.filter((item) => item.state === state).map(({ text }) => text);
  return { drafts: textsOf("draft"), waiting: textsOf("waiting"), sending: textsOf("sending"), items };
};

test("opening what was saved and closing again writes nothing but the window that has the draft", async () => {
  const { disk, read, opened } = await saved({ text: "read", sending: [] });
  await (await (await device()).start(opened)).close();
  const [before] = (await read()).items;
  await (await (await device()).start(opened)).close();
  const [after] = (await read()).items;
  expect([after?.text, after?.id, after?.state, (await disk.heads()).length]).toEqual(["read", before?.id, "draft", 1]);
});

test("one receipt in an idle window cannot erase another window's draft, queue or picture", async () => {
  const { disk, opened, read } = await saved();
  let answer = () => {};
  const a = await (await device()).start(opened, { ...memoryStorage(), record: (_chat, id) => new Promise((resolve) => { answer = () => resolve(receipt(id)); }) });
  const b = await (await device()).start(opened, { ...memoryStorage(), record: async (_chat, id) => receipt(id) });
  b.queueUp("queued");
  b.writeDraft((draft) => ({ ...draft, text: "typed", attachments: [picture] }));
  await b.flush();
  answer();
  await settle();
  await a.flush();
  const { drafts, waiting, sending, items } = await read();
  expect([drafts, waiting, sending, await disk.readBlob("item-" + items.find(({ text }) => text === "typed")!.id, "pic")]).toEqual([["typed"], ["queued"], [], picture.dataUrl]);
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
  const { drafts, waiting } = await read();
  expect([drafts, waiting]).toEqual([["new draft"], ["edited", "second"]]);
});

test("close before opening joins what the device had before the first flush", async () => {
  const { disk, read } = await saved({ text: "old" });
  let open = () => {};
  const lifetime = new AbortController();
  const page = await (await device()).start(new Promise((resolve) => { open = () => resolve(disk); }), { ...memoryStorage(), record: unanswered }, lifetime);
  page.write("typed");
  lifetime.abort();
  const closing = page.flush();
  open();
  expect(await Promise.race([closing.then(() => "saved"), settle().then(() => "stalled")])).toBe("saved");
  const { drafts, sending } = await read();
  expect([drafts, sending]).toEqual([["old\n\ntyped"], ["earlier"]]);
});

test("a missing chat check cannot delay a local flush", async () => {
  const { opened, read } = await saved({ text: "not shown", sending: [] }, "elsewhere");
  const page = await (await device()).start(opened, { ...memoryStorage(), gone: () => new Promise(() => {}) });
  page.write("independent");
  await Promise.race([page.flush(), settle()]);
  expect((await read()).drafts.sort()).toEqual(["independent", "not shown"]);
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
  expect([(await read()).sending, page.draft().text]).toEqual([["earlier"], ""]);
  page.write("next question");
  received = true;
  app.online.set(true);
  await settle();
  await page.flush();
  expect((await read()).sending).toEqual([]);
  page.sendDraft("m");
  await settle();
  expect(app.sent).toEqual(["next question (m)"]);
});

test("a stalled lookup cannot hold a receipt for its neighbour", async () => {
  const { opened, read } = await saved({ sending: [earlier, { ...earlier, id: "other", text: "other" }] });
  const page = await (await device()).start(opened, { ...memoryStorage(), record: async (_chat, id) => id === "other" ? receipt(id) : unanswered() });
  await Promise.race([page.flush(), settle()]);
  expect((await read()).sending).toEqual(["earlier"]);
});

test("a device that takes nothing more keeps what was there, with its pictures", async () => {
  const { disk } = await saved({ text: "previous", sending: [{ ...earlier, attachments: [{ ...picture, dataUrl: "" }] }] });
  await disk.writeBlob("new", "pic", picture.dataUrl);
  const page = await (await device()).start(Promise.resolve({ ...disk, write: async () => { throw new Error("Full"); } }), { ...memoryStorage(), record: async (_chat, id) => receipt(id) });
  await page.flush();
  const record = await disk.record("new", "new");
  expect([page.lasting(), decode<Before>(record!.data).text, await disk.readBlob("new", "pic")]).toEqual([false, "previous", picture.dataUrl]);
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
  expect([(await read()).items, page.draft().text, page.returned()]).toEqual([[], "", {}]);
});

test("deleting an original in an older window also removes an edit saved since it opened", async () => {
  const disk = locked();
  const old = await (await device()).start(Promise.resolve(disk));
  const { read } = await saved({ text: "keep", sending: [{ ...earlier, edits: "original" }] }, "chat", disk);
  await (await device()).start(Promise.resolve(disk), { ...memoryStorage(), record: unanswered });
  expect((await read()).sending).toEqual(["earlier"]);
  await old.erase(["original"]);
  expect([(await read()).drafts, (await read()).sending]).toEqual([["keep"], []]);
});

test("an explicit Stop and Send releases a held draft just once", async () => {
  const { opened } = await saved({ sending: [], queue: [{ id: "h", model: "m", text: "held", attachments: [], held: true }] }, "chat");
  const app = await device();
  const page = await app.start(opened);
  page.write("one");
  page.sendDraft("m");
  await settle();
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
  await settle();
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
  await right.close();
  const again = await (await device()).start(opened);
  expect(again.queue().map(({ id, text, held }) => [id, text, held])).toEqual([[held.id, "best", true]]);
});

test("a missing picture does not turn the same draft into a competing one", async () => {
  const { opened } = await saved({ sending: [], text: "with", attachments: [{ ...picture, dataUrl: "" }] });
  const page = await (await device()).start(opened);
  page.write("with more");
  await page.close();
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

test("two windows keep a draft each, and a closed window's goes to the one that was opened after it", async () => {
  const disk = locked();
  const open = async () => (await device()).start(Promise.resolve(disk));
  const first = await open();
  first.write("first");
  await first.flush();
  const second = await open();
  const third = await open();
  expect([second.draft().text, second.waiting()]).toEqual(["", []]);
  third.write("third");
  await first.close();
  expect([second.draft().text, third.draft().text, third.waiting()]).toEqual(["first", "third", []]);
  second.write("second");
  await second.close();
  await third.close();
  // The newest is in the field. The other one waits for the user.
  const last = await open();
  expect([last.draft().text, last.queue().map(({ text, held }) => [text, held])]).toEqual(["second", [["third", true]]]);
  await last.close();
  const again = await open();
  expect([again.draft().text, again.waiting()]).toEqual(["second", ["third"]]);
});

test("a held message does not go by itself when the reply ends", async () => {
  const { opened } = await saved({ sending: [], queue: [{ id: "h", model: "m", text: "held", attachments: [], held: true }] }, "chat");
  const app = await device();
  const page = await app.start(opened);
  page.write("one");
  page.sendDraft("m");
  await settle();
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

for (const delay of [0, 120]) for (const way of ["by the user", "at the end of the reply", "from the page of a new chat"]) test(`one waiting message that two windows send in the same moment goes once: ${way}, ${delay} ms apart on the device`, async () => {
  const key = way.includes("new") ? "new" : "chat";
  const { disk, opened, read } = await saved({ sending: [], queue: [{ id: "q", model: "m", text: "question", attachments: [] }] }, key);
  const slow: ChatStorage = { ...disk, write: async (record) => { await new Promise((resolve) => setTimeout(resolve, delay)); await disk.write(record); } };
  const service = memoryStorage();
  const apps = [await device(), await device()];
  const pages = [];
  for (const [at, app] of apps.entries()) {
    if (key === "new") app.state.update((all) => ({ ...all, selectedId: `chat${at}`, conversations: all.conversations.map((chat) => ({ ...chat, id: `chat${at}` })) }));
    else app.engine.send({ text: "before", id: "before" }, "m");
    pages.push(await app.start(at ? Promise.resolve(slow) : opened, service));
  }
  for (const [at, app] of apps.entries()) if (way.includes("reply")) app.end(); else pages[at]!.sendQueued();
  await new Promise((resolve) => setTimeout(resolve, delay * 3 + 40));
  expect(apps.flatMap(({ sent }) => sent.filter((text) => text.startsWith("question")))).toEqual(["question (m)"]);
  const sender = pages[apps.findIndex(({ sent }) => sent.some((text) => text.startsWith("question")))]!;
  sender.noteStored("q");
  await new Promise((resolve) => setTimeout(resolve, delay + 40));
  expect([pages.map((page) => [page.waiting(), page.pending()]), (await read()).items]).toEqual([[[[], []], [[], []]], []]);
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

/** A device that can refuse to write, or never answer. */
function troubled() {
  const disk = locked();
  const now: { trouble?: "fails" | "hangs" } = {};
  const step = <T extends unknown[], R>(work: (...given: T) => Promise<R>) => (...given: T): Promise<R> =>
    now.trouble === "hangs" ? new Promise(() => {}) : now.trouble ? Promise.reject(new Error("Full")) : work(...given);
  return { disk, now, opened: Promise.resolve<ChatStorage>({ ...disk, write: step(disk.write), remove: step(disk.remove) }) };
}

for (const trouble of ["fails", "hangs"] as const) test(`a direct Send shows at once and goes although its note ${trouble}, and after closing right then neither comes back nor goes again`, async () => {
  for (const key of ["chat", "new"]) {
    const { disk, now, opened } = troubled();
    const app = await device();
    if (key === "chat") app.engine.send({ text: "before" }, "m");
    app.end();
    app.sent.length = 0;
    const lifetime = new AbortController();
    const page = await app.start(opened, memoryStorage(), lifetime);
    page.write("question");
    await page.flush();
    now.trouble = trouble;
    page.sendDraft("m");
    const shown = () => page.departing("chat").map((message) => message.parts);
    expect([page.draft().text, page.waiting(), shown(), page.going()]).toEqual(["", [], [[{ type: "text", text: "question" }]], true]);
    // Enter once more.
    expect(page.sendDraft("m")).toBe(false);
    await settle();
    if (trouble === "hangs") {
      expect(app.sent).toEqual([]);
      await new Promise((resolve) => setTimeout(resolve, 2050));
    }
    expect([app.sent, shown()]).toEqual([["question (m)"], []]);
    lifetime.abort();
    await settle();
    // The draft is still on the device. The id in the chat tells that it has gone.
    expect((await itemsOn(disk)).drafts).toEqual(["question"]);
    const service = memoryStorage();
    const { messages } = app.state().conversations[0]!;
    for (const message of messages) await service.write({ chat: "chat", id: message.id, revision: 1, data: encodeMessage(message) });
    const again = await device({ ...app, state: () => ({ ...app.state(), conversations: app.state().conversations.map((chat) => ({ ...chat, messages: [] })) }) });
    // The browser frees the locks of a closed window.
    const next = await again.start(Promise.resolve({ ...disk, alone: inTurns() }), service);
    expect([next.draft().text, next.waiting(), next.pending(), again.sent]).toEqual(["", [], [], []]);
    await next.flush();
    expect((await itemsOn(disk)).items).toEqual([]);
  }
}, 15_000);

test("the draft of a send whose note failed can be written on, and only the new words are left once the chat has the others", async () => {
  const { opened, disk } = await saved({ text: "sent before", sending: [], attachments: [] }, "chat");
  const first = await (await device()).start(opened);
  await first.close();
  let answer = () => {};
  const service = { ...memoryStorage(), record: (chat: string, id: string) => new Promise<{ chat: string; id: string; revision: number; data: string }>((resolve) => { answer = () => resolve({ chat, id, revision: 1, data: "" }); }) };
  const app = await device();
  app.engine.send({ text: "before" }, "m");
  const page = await app.start(Promise.resolve(disk), service);
  page.write("sent before\n\nand more");
  await page.flush();
  answer();
  await settle();
  await page.close();
  expect([page.draft().text, (await itemsOn(disk)).drafts]).toEqual(["and more", ["and more"]]);
});

test("a message that was sent, and then deleted or edited in its chat, is not taken for one that never arrived", async () => {
  const message: Message = { role: "user", id: earlier.id, parentId: null, createdAt: 0, parts: [{ type: "text", text: "earlier" }] };
  const other: Message = { ...message, id: "version", parts: [{ type: "text", text: "better" }] };
  for (const stored of [[{ ...message, parts: [], erased: true as const }], [message, other]]) {
    const { opened, read } = await saved();
    const service = memoryStorage();
    for (const one of stored) await service.write({ chat: "chat", id: one.id, revision: 1, data: encodeMessage(one) });
    const page = await (await device()).start(opened, service);
    await page.flush();
    expect([page.pending(), page.draft().text, (await read()).items]).toEqual([[], "", []]);
  }
  // So it is when its whole chat was deleted.
  const { opened, read } = await saved({ sending: [{ ...earlier, chat: "deleted" }] });
  const page = await (await device()).start(opened, { ...memoryStorage(), removed: async () => ({ chats: [{ chat: "deleted", at: 1 }], messages: [], evicted: false }) });
  await page.flush();
  expect([page.pending(), (await read()).items]).toEqual([[], []]);
});

test("Add to draft in two windows at the same moment gives the words to one of them", async () => {
  const { opened, read } = await saved();
  const pages = [await (await device()).start(opened), await (await device()).start(opened)];
  await Promise.all(pages.map((page) => page.takeBack(earlier.id)));
  await settle();
  expect([pages.map((page) => page.draft().text).sort(), pages.flatMap((page) => page.pending())]).toEqual([["", "earlier"], []]);
  const { drafts, sending } = await read();
  expect([drafts, sending]).toEqual([["earlier"], []]);
});

test("what another window has taken back is not taken a second time, whatever else is learned in that moment", async () => {
  const { disk } = await saved({ sending: [earlier, { ...earlier, id: "other", text: "other" }] }, "chat");
  const answer = gate();
  const reading = gate();
  const slow = { now: false };
  const second = await (await device()).start(Promise.resolve({ ...disk, heads: async () => { const found = await disk.heads(); if (slow.now) await reading.passed; return found; } }), { ...memoryStorage(), record: async (_chat, id) => { if (id === "other") await answer.passed; return undefined; } });
  const first = await (await device()).start(Promise.resolve(disk));
  await first.takeBack("before");
  await first.flush();
  slow.now = true;
  const taken = second.takeBack("before");
  await settle();
  answer.open();
  await settle();
  reading.open();
  await taken;
  expect([first.draft().text, second.draft().text, second.pending().map(({ text }) => text)]).toEqual(["earlier", "", ["other"]]);
});
test("the words that one window takes back are its own until they are written, also behind an older write", async () => {
  const { disk, read } = await saved();
  let slow = 0;
  const device1 = { ...disk, write: async (record: Parameters<ChatStorage["write"]>[0]) => { await new Promise((resolve) => setTimeout(resolve, slow)); await disk.write(record); } };
  const first = await (await device()).start(Promise.resolve(device1));
  const second = await (await device()).start(Promise.resolve(disk));
  slow = 40;
  first.write("typed");
  void first.flush();
  await settle();
  await first.takeBack(earlier.id);
  await second.takeBack(earlier.id);
  await first.flush();
  await second.flush();
  expect([first.draft().text, second.draft().text, (await read()).drafts]).toEqual(["earlier\n\ntyped", "", ["earlier\n\ntyped"]]);
});

test("what is still being written while a window closes is there before another window goes on with it", async () => {
  const disk = locked();
  let refused = Infinity;
  const write = async (record: Parameters<ChatStorage["write"]>[0]) => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (refused++ < 1) throw new Error("Full");
    await disk.write(record);
  };
  const lifetime = new AbortController();
  const first = await (await device()).start(Promise.resolve({ ...disk, write }), memoryStorage(), lifetime);
  const second = await (await device()).start(Promise.resolve(disk));
  first.write("old");
  await first.flush();
  const third = await (await device()).start(Promise.resolve(disk));
  first.write("new");
  refused = 0;
  // The page is hidden in the moment that it is closed, and the first write fails.
  lifetime.abort();
  await first.flush();
  await settle();
  await settle();
  await Promise.all([second.flush(), third.flush()]);
  expect([[second.draft().text, third.draft().text].join(""), (await itemsOn(disk)).drafts]).toEqual(["new", ["new"]]);
});

test("a draft that is sent or queued while it is being written does not come back into the field", async () => {
  for (const way of ["send", "queue"]) {
    const { disk } = await saved({ text: "one", sending: [] }, "chat");
    const app = await device();
    app.engine.send({ text: "before", id: "before" }, "m");
    app.end();
    let [slow, answers] = [0, false];
    const write = async (record: Parameters<ChatStorage["write"]>[0]) => { await new Promise((resolve) => setTimeout(resolve, slow)); await disk.write(record); };
    const page = await app.start(Promise.resolve({ ...disk, write }), { ...memoryStorage(), record: () => answers ? Promise.resolve(undefined) : unanswered() });
    answers = true;
    slow = 40;
    if (way === "queue") page.enqueueDraft("m");
    const written = page.flush();
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (way === "send") page.sendDraft("m");
    else {
      app.online.set(false);
      app.online.set(true);
    }
    await written;
    await page.flush();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect([page.draft().text, page.waiting(), app.sent.slice(1)]).toEqual(way === "send" ? ["", [], ["one (m)"]] : ["", ["one"], []]);
  }
});

test("a draft that is typed on while another one is written stays on the device until the new words are there", async () => {
  const { disk } = await saved({ text: "one", sending: [] }, "chat");
  await saved({ text: "two", sending: [] }, "other", disk);
  const app = await device();
  app.engine.send({ text: "before" }, "m");
  app.end();
  app.state.update((all) => ({ ...all, conversations: [...all.conversations, { ...all.conversations[0]!, id: "other" }] }));
  // Nobody can say yet whether they had been sent, so new words are a new message.
  let slow = 0;
  const gone: string[] = [];
  const page = await app.start(Promise.resolve({
    ...disk,
    write: async (record) => { await new Promise((resolve) => setTimeout(resolve, slow)); await disk.write(record); },
    remove: async (which) => {
      await disk.remove(which);
      const { drafts } = await itemsOn(disk);
      for (const word of ["one", "two"]) if (!drafts.some((text) => text.startsWith(word))) gone.push(word);
    },
  }), { ...memoryStorage(), record: unanswered });
  expect([page.draft("chat").text, page.draft("other").text]).toEqual(["one", "two"]);
  gone.length = 0;
  slow = 30;
  const written = page.flush();
  await new Promise((resolve) => setTimeout(resolve, 10));
  for (const chat of ["chat", "other"]) page.writeDraft((draft) => ({ ...draft, text: `${draft.text} more` }), chat);
  await written;
  await page.flush();
  expect([gone, (await itemsOn(disk)).drafts.sort()]).toEqual([[], ["one more", "two more"]]);
});

test("a message that another window sent while this one waited to send it is not taken back from there", async () => {
  const { disk, opened, read } = await saved({ sending: [], queue: [{ id: "q", model: "m", text: "question", attachments: [] }] }, "chat");
  const [sender, other] = [await device(), await device()];
  for (const { engine, end } of [sender, other]) { engine.send({ text: "before", id: "before" }, "m"); end(); }
  const first = await sender.start(opened);
  const heads = async () => { await new Promise((resolve) => setTimeout(resolve, 5)); return disk.heads(); };
  const second = await other.start(Promise.resolve({ ...disk, heads }), { ...memoryStorage(), record: unanswered });
  await settle();
  first.sendQueued();
  await settle();
  second.sendQueued();
  await settle();
  first.noteStored("q");
  await settle();
  await settle();
  expect([sender.sent, other.sent, second.waiting(), second.pending(), (await read()).items]).toEqual([["before (m)", "question (m)"], ["before (m)"], [], [], []]);
});

test("a message that another window sent while this one asked for it does not wait here again when the service fails", async () => {
  const entry = (id: string) => ({ id, model: "m", text: id, attachments: [] });
  const { opened, read } = await saved({ sending: [], queue: [entry("one"), entry("two")] }, "chat");
  const [sender, other] = [await device(), await device()];
  for (const { engine, end } of [sender, other]) { engine.send({ text: "before", id: "before" }, "m"); end(); }
  const first = await sender.start(opened);
  const fails: (() => void)[] = [];
  const second = await other.start(opened, { ...memoryStorage(), record: () => new Promise((_, reject) => { fails.push(() => reject(new Error("No answer"))); }) });
  second.sendQueued("two");
  await settle();
  first.sendQueued("two");
  await settle();
  await second.flush();
  for (const fail of fails) fail();
  await settle();
  expect([sender.sent, second.waiting(), second.pending().map(({ text }) => text)]).toEqual([["before (m)", "two (m)"], ["one"], ["two"]]);
  first.noteStored("two");
  await settle();
  await second.flush();
  expect([other.sent, (await read()).items.map(({ text }) => text)]).toEqual([["before (m)"], ["one"]]);
});

test("what was written behind the first message of a chat that never came to be is found on the page of a new one", async () => {
  const app = await device();
  const disk = locked();
  const first = await app.start(Promise.resolve(disk));
  first.write("One");
  first.sendDraft("m");
  await settle();
  first.queueUp("Two");
  first.write("Three");
  await first.close();
  const again = await device();
  again.state.update((all) => ({ ...all, selectedId: "fresh", conversations: all.conversations.map((chat) => ({ ...chat, id: "fresh" })) }));
  const next = await again.start(Promise.resolve(disk));
  expect([next.pending().map(({ text, missing }) => [text, missing]), next.waiting(), next.hold(), next.draft().text]).toEqual([[["One", true]], ["Two"], "closed", "Three"]);
  await next.takeBack(next.pending()[0]!.id);
  expect([next.draft().text, next.waiting(), again.sent]).toEqual(["One\n\nThree", ["Two"], []]);
});

test("a read that fails for a moment is told and tried again, and never taken for nothing", async () => {
  const { disk } = await saved({ text: "draft", queue: [{ id: "q", model: "m", text: "queued", attachments: [] }] });
  let fails = true;
  let told = 0;
  const page = await (await device()).start(Promise.resolve({ ...disk, heads: async () => { if (fails) throw new Error("Busy"); return disk.heads(); } }), memoryStorage(), new AbortController(), () => { told += 1; });
  page.write("typed");
  await page.flush();
  expect([told, page.lasting(), (await itemsOn(disk)).drafts]).toEqual([1, false, ["typed"]]);
  fails = false;
  await page.flush();
  expect([page.lasting(), page.draft().text, page.waiting(), page.pending().length]).toEqual([true, "draft\n\ntyped", ["queued"], 1]);
});

test("what was changed or removed here stays so when the device is read again before that is written", async () => {
  const disk = locked();
  let fails = true;
  const page = await (await device()).start(Promise.resolve({ ...disk, heads: async () => { if (fails) throw new Error("Busy"); return disk.heads(); } }));
  for (const text of ["old", "gone"]) page.queueUp(text);
  await page.flush();
  const [old, gone] = page.queue();
  page.changeQueued(old!.id, "new");
  page.removeQueued(gone!.id);
  fails = false;
  await page.flush();
  expect([page.waiting(), (await itemsOn(disk)).waiting]).toEqual([["new"], ["new"]]);
});
test("a waiting message does not go while it cannot be noted, and can be sent again", async () => {
  const { disk, now, opened } = troubled();
  await saved({ sending: [], queue: [{ id: "q", model: "m", text: "queued", attachments: [] }] }, "chat", disk);
  const app = await device();
  app.engine.send({ text: "before" }, "m");
  app.end();
  app.sent.length = 0;
  const page = await app.start(opened);
  now.trouble = "fails";
  page.sendQueued();
  await settle();
  expect([app.sent, page.waiting(), page.lasting()]).toEqual([[], ["queued"], false]);
  now.trouble = undefined;
  page.sendQueued();
  await settle();
  expect([app.sent, page.waiting()]).toEqual([["queued (m)"], []]);
});

test("a message does not go without its picture while that cannot be read", async () => {
  const { disk } = await saved({ sending: [], queue: [{ id: "q", model: "m", text: "queued", attachments: [{ ...picture, dataUrl: "" }] }] }, "chat");
  await disk.writeBlob("chat", "pic", picture.dataUrl);
  await (await (await device()).start(Promise.resolve(disk))).close();
  let fails = true;
  const app = await device();
  app.engine.send({ text: "before" }, "m");
  app.end();
  app.sent.length = 0;
  const page = await app.start(Promise.resolve({ ...disk, readBlob: async (chat, id) => { if (fails) throw new Error("Busy"); return disk.readBlob(chat, id); } }));
  page.sendQueued();
  await settle();
  expect([app.sent, page.waiting()]).toEqual([[], ["queued"]]);
  fails = false;
  page.sendQueued();
  await settle();
  expect([app.sent, page.waiting()]).toEqual([["queued (m)"], []]);
});

test("a message whose picture is gone does not go without it, and says so", async () => {
  const { opened } = await saved({ sending: [], queue: [{ id: "q", model: "m", text: "explain this", attachments: [{ ...picture, dataUrl: "" }] }] });
  const app = await device();
  const page = await app.start(opened);
  page.sendQueued();
  await settle();
  expect([app.sent, page.waiting(), page.hold(), page.queue()[0]?.attachments.map(({ id }) => id)]).toEqual([[], ["explain this"], "picture", ["pic"]]);
});

test("words written since stay when the message arrives that another window sent", async () => {
  const disk = locked();
  const [sender, other] = [await device(), await device()];
  for (const { engine, end } of [sender, other]) { engine.send({ text: "before", id: "before" }, "m"); end(); }
  const first = await sender.start(Promise.resolve(disk));
  first.queueUp("old");
  await first.flush();
  const second = await other.start(Promise.resolve(disk));
  const { id } = second.queue()[0]!;
  first.sendQueued();
  await settle();
  second.changeQueued(id, "rewrite");
  for (const page of [first, second]) page.noteStored(id);
  await settle();
  expect(second.queue().map(({ text, held }) => [text, held])).toEqual([["rewrite", true]]);
  await first.close();
  await second.close();
  expect([sender.sent, (await itemsOn(disk)).items.map(({ text }) => text)]).toEqual([["before (m)", "old (m)"], ["rewrite"]]);
});

test("a message that never arrived stays on the device until its new wording is written there", async () => {
  const disk = locked();
  const first = await device();
  const before = await first.start(Promise.resolve(disk));
  before.write("one");
  before.sendDraft("m");
  await settle();
  first.reply("error", "over");
  const full = { now: true };
  const again = await (await device({ ...first })).start(Promise.resolve({ ...disk, write: async (record) => { if (full.now) throw new Error("No room"); await disk.write(record); } }));
  const answer = again.edit(first.state().conversations[0]!.messages[0]!.id, "two", "m");
  await settle();
  expect((await itemsOn(disk)).items.map(({ text }) => text)).toEqual(["one"]);
  full.now = false;
  await again.flush();
  await answer;
  expect((await itemsOn(disk)).items.map(({ text }) => text)).toEqual(["two"]);
});
test("words written while this window learns that another one sent the message stay", async () => {
  const { disk } = await saved({ sending: [], queue: [{ id: "q", model: "m", text: "old", attachments: [{ ...picture, dataUrl: "" }] }] }, "chat");
  await disk.writeBlob("chat", "pic", picture.dataUrl);
  const [sender, other] = [await device(), await device()];
  for (const { engine, end } of [sender, other]) { engine.send({ text: "before", id: "before" }, "m"); end(); }
  const reading = gate();
  const slow = { now: false, asked: false };
  const second = await other.start(Promise.resolve({ ...disk, readBlob: async (...place) => { if (slow.now) { slow.asked = true; await reading.passed; } return disk.readBlob(...place); } }), { ...memoryStorage(), record: async () => { throw new Error("No answer"); } });
  const first = await sender.start(Promise.resolve(disk));
  first.sendQueued();
  await settle();
  slow.now = true;
  other.online.set(false);
  await settle();
  other.online.set(true);
  await settle();
  expect(slow.asked).toBe(true);
  second.changeQueued("q", "rewrite");
  reading.open();
  await settle();
  await second.flush();
  expect([sender.sent, second.waiting(), (await itemsOn(disk)).waiting]).toEqual([["before (m)", "old (m)"], ["rewrite"], ["rewrite"]]);
});
test("what was written behind a first message that could not be noted stays when its chat never came to be", async () => {
  const disk = locked();
  const write = async (record: Parameters<ChatStorage["write"]>[0]) => {
    if (decode<Unsent>(record.data).state === "sending") throw new Error("Full");
    await disk.write(record);
  };
  const first = await (await device()).start(Promise.resolve({ ...disk, write }));
  first.write("One");
  await first.flush();
  first.sendDraft("m");
  await settle();
  first.queueUp("Two");
  first.write("Three");
  await first.close();
  const again = await device();
  again.state.update((all) => ({ ...all, selectedId: "fresh", conversations: all.conversations.map((chat) => ({ ...chat, id: "fresh" })) }));
  const next = await again.start(Promise.resolve(disk));
  await next.flush();
  expect([next.draft().text, next.waiting().sort(), (await itemsOn(disk)).items.map(({ text }) => text).sort()]).toEqual(["One", ["Three", "Two"], ["One", "Three", "Two"]]);
});

test("a second message to a chat that never came to be is shown on the page of a new one", async () => {
  const { opened } = await saved({ sending: [{ ...earlier, chat: "never" }] }, "never");
  const page = await (await device()).start(opened);
  expect(page.pending().map(({ text, missing }) => [text, missing])).toEqual([["earlier", true]]);
});

test("a window that was opened before another one wrote anything goes on with its draft", async () => {
  const disk = locked();
  const tab = channel();
  const open = async () => (await device()).start(Promise.resolve(disk), undefined, undefined, undefined, tab());
  const [first, second] = [await open(), await open()];
  first.write("after");
  await settle();
  await first.close();
  expect([second.draft().text, second.waiting()]).toEqual(["after", []]);
});

test("whether a message arrived is also asked when it is read later, or comes from a window that closed", async () => {
  const { disk } = await saved();
  let fails = true;
  const later = await (await device()).start(Promise.resolve({ ...disk, heads: async () => { if (fails) throw new Error("Busy"); return disk.heads(); } }), { ...memoryStorage(), record: async (_chat, id) => receipt(id) });
  fails = false;
  await later.flush();
  await settle();
  expect(later.pending()).toEqual([]);

  const { disk: shared, now, opened } = troubled();
  const first = await (await device()).start(opened);
  first.write("question");
  await first.flush();
  const [{ id }] = (await itemsOn(shared)).items as [Unsent];
  const service = memoryStorage();
  const second = await (await device()).start(Promise.resolve(shared), service);
  now.trouble = "fails";
  first.sendDraft("m");
  await settle();
  await service.write(receipt(id));
  first.noteStored(id);
  await first.close();
  await settle();
  expect([second.draft().text, second.waiting()]).toEqual(["", []]);
});

for (const [name, texts, kept] of [["one wording", ["two", "two"], []], ["another wording in each", ["two", "three"], ["three"]]] as const) test(`an edit that came back goes once when two windows send it: ${name}`, async () => {
  const disk = locked();
  const service = memoryStorage();
  const original: Message = { role: "user", id: "m1", parentId: null, createdAt: 0, parts: [{ type: "text", text: "one" }] };
  await service.write({ chat: "chat", id: "m1", revision: 1, data: encodeMessage(original) });
  const open = async () => {
    const app = await device();
    app.add(original);
    return { app, page: await app.start(Promise.resolve(disk), service) };
  };
  const before = await open();
  await before.page.edit("m1", "two", "m");
  await before.page.close();
  const tabs = [await open(), await open()];
  expect(tabs.map(({ page }) => page.returned().m1?.text)).toEqual(["two", "two"]);
  const sending = tabs.map(({ page }, at) => page.edit("m1", texts[at]!, "m"));
  await settle();
  expect(tabs.flatMap(({ app }) => app.sent)).toEqual(["two for m1"]);
  const { id } = (await itemsOn(disk)).items[0]!;
  await service.write({ chat: "chat", id, revision: 1, data: encodeMessage({ ...original, id, parts: [{ type: "text", text: "two" }] }) });
  tabs[0]!.page.noteStored(id);
  await Promise.all(sending);
  await settle();
  expect([tabs.flatMap(({ app }) => app.sent), tabs[1]!.page.returned(), tabs[1]!.page.waiting(), (await itemsOn(disk)).items.map(({ text }) => text)]).toEqual([["two for m1"], {}, kept, kept]);
});

test("of two edits of one message that came back, sending or giving up the one that shows leaves the other", async () => {
  const edit = (id: string, text: string) => ({ ...earlier, id, text, edits: "m1" });
  const original: Message = { role: "user", id: "m1", parentId: null, createdAt: 0, parts: [{ type: "text", text: "one" }] };
  for (const way of ["sent", "given up"]) {
    const { opened } = await saved({ sending: [edit("a", "two"), edit("b", "three")] }, "chat");
    const service = memoryStorage();
    await service.write({ chat: "chat", id: "m1", revision: 1, data: encodeMessage(original) });
    const app = await device();
    app.add(original);
    const page = await app.start(opened, service);
    const { text } = page.returned().m1!;
    if (way === "sent") void page.edit("m1", text, "m");
    else page.endEdit("m1");
    await settle();
    expect([text, page.returned().m1?.text].sort()).toEqual(["three", "two"]);
  }
});

test("an edit that came back goes once, also when the window that sent it closes before it knows", async () => {
  const disk = locked();
  const service = memoryStorage();
  const original: Message = { role: "user", id: "m1", parentId: null, createdAt: 0, parts: [{ type: "text", text: "one" }] };
  await service.write({ chat: "chat", id: "m1", revision: 1, data: encodeMessage(original) });
  const open = async () => {
    const app = await device();
    app.add(original);
    return { app, page: await app.start(Promise.resolve(disk), service) };
  };
  const before = await open();
  await before.page.edit("m1", "two", "m");
  await before.page.close();
  const tabs = [await open(), await open()] as const;
  for (const { page } of tabs) void page.edit("m1", "two", "m");
  await settle();
  const { id } = (await itemsOn(disk)).items[0]!;
  await service.write({ chat: "chat", id, revision: 1, data: encodeMessage({ ...original, id, parts: [{ type: "text", text: "two" }] }) });
  await tabs[0].page.close();
  await settle();
  expect([tabs.flatMap(({ app }) => app.sent), tabs[1].page.returned(), (await itemsOn(disk)).items]).toEqual([["two for m1"], {}, []]);
});

test("what a window took back into its draft is not offered any more by the one that goes on with that draft", async () => {
  const { opened } = await saved();
  const tab = channel();
  const open = async () => (await device()).start(opened, undefined, undefined, undefined, tab());
  const [first, second] = [await open(), await open()];
  await first.takeBack(earlier.id);
  await first.close();
  expect([second.draft().text, second.pending()]).toEqual(["earlier", []]);
});

test("the lock of a message that was taken back lasts until the draft with it is written, not until an older write ends", async () => {
  const { disk } = await saved();
  const [asked, answered, firstWrite, older, secondWrite, newer] = [gate(), gate(), gate(), gate(), gate(), gate()];
  let waits = false;
  let writes = 0;
  const write = async (record: Parameters<ChatStorage["write"]>[0]) => {
    if (waits && ++writes === 1) { firstWrite.open(); await older.passed; }
    else if (waits) { secondWrite.open(); await newer.passed; }
    await disk.write(record);
  };
  const first = await (await device()).start(Promise.resolve({ ...disk, write }), { ...memoryStorage(), record: async () => { if (waits) { asked.open(); await answered.passed; } return undefined; } });
  const second = await (await device()).start(Promise.resolve(disk));
  waits = true;
  const taking = first.takeBack(earlier.id);
  await asked.passed;
  first.write("typed");
  const flushed = first.flush();
  await firstWrite.passed;
  answered.open();
  await taking;
  older.open();
  await flushed;
  await secondWrite.passed;
  const takingToo = second.takeBack(earlier.id);
  await settle();
  const theirs = second.draft().text;
  newer.open();
  await takingToo;
  await first.flush();
  expect([first.draft().text, theirs]).toEqual(["earlier\n\ntyped", ""]);
});

test("a draft that two windows went on with one after the other still goes once its first wording is known to have arrived", async () => {
  const disk = locked();
  const first = await (await device()).start(Promise.resolve(disk));
  first.write("sent");
  await first.close();
  const { id } = (await itemsOn(disk)).items[0]!;
  const open = async (fresh: string, service: ChatStorage) => {
    const app = await device();
    app.state.update((all) => ({ ...all, selectedId: fresh, conversations: all.conversations.map((chat) => ({ ...chat, id: fresh })) }));
    return app.start(Promise.resolve(disk), service);
  };
  await (await open("second", { ...memoryStorage(), record: unanswered })).close();
  const service = memoryStorage();
  await service.write(receipt(id));
  expect((await open("third", service)).draft().text).toBe("");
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
