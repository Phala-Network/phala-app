import { signal } from "nsh";
import { expect, open, test } from "nsh/test";
import { KeyLost, sealedStorage } from "./engine/sealed";
import { type ChatStorage, inTurns, type KeyValues, memoryStorage, memoryValues, plainStorage } from "./engine/storage";
import { append } from "./engine/tree";
import type { Unsent } from "./engine/drafts";
import { decode, encode, encodeMessage } from "./engine/stored";
import type { AssistantMessage, Attachment, ChatState, Conversation, Message } from "./engine/types";
import { createEdits } from "./Messages";
import { createUnsent, type ErasedNews, type ReturnedEdit } from "./unsent";

const waitFor = (time: number) => new Promise((resolve) => setTimeout(resolve, time));
const settle = () => waitFor(20);

/** Chats whose replies the test ends as it likes, on a device that can be closed and opened. */
async function device(before?: { values: KeyValues; secret: CryptoKey; state: () => ChatState }) {
  const values = before?.values ?? memoryValues();
  const secret = before?.secret ?? await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const chat = (temporary = false): Conversation => ({ id: "chat", title: "", createdAt: 0, updatedAt: 0, messages: [], chosen: {}, ...(temporary && { temporary }) });
  const state = signal<ChatState>(before?.state() ?? {
    conversations: [chat()], projects: [], selectedId: "chat", reconnecting: [], channel: { state: "verifying" }, history: { state: "ready", unreadable: 0 }, settings: { instructions: "" },
  });
  const change = (update: (conversation: Conversation) => Conversation) => state.update((all) => ({ ...all, conversations: all.conversations.map(update) }));
  const add = (message: Message, id = state().selectedId) => change((conversation) => conversation.id === id ? append(conversation, message) : conversation);
  const addChat = (id: string) => state.update((all) => ({ ...all, conversations: [...all.conversations, { ...chat(), id }] }));
  const online = signal(true);
  const sent: string[] = [];
  /** The messages that began a chat without the computer. */
  const without: string[] = [];
  const withComputer: string[] = [];
  const turnOff = (off = true) => change((conversation) => ({ ...conversation, computer: off ? false : undefined }));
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
    send(draft: { text: string; id?: string; research?: true; computer?: false; withComputer?: boolean }, model: string, to = state().selectedId) {
      const id = draft.id ?? crypto.randomUUID();
      const parentId = state().conversations.find((chat) => chat.id === to)?.messages.at(-1)?.id ?? null;
      sent.push(`${draft.text} (${model})${draft.research ? " as a research" : ""}`);
      if (draft.computer === false) without.push(draft.text);
      if (draft.withComputer) withComputer.push(draft.text);
      add({ role: "user", id, parentId, createdAt: 0, parts: [{ type: "text", text: draft.text }] }, to);
      add({ role: "assistant", id: `${id}-reply`, parentId: id, createdAt: 0, model, status: "streaming", parts: [], responses: [], run: { id, cursor: 0, at: 0, state: "open" } }, to);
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
  return { start, engine, add, addChat, refuses, values, secret, state, sent, without, withComputer, turnOff, woken, reply, online, end: () => reply("done", "over"), temporary: () => change(() => chat(true)) };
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

  const texts = ({ returned }: { returned: () => readonly ReturnedEdit[] }) => returned().map(({ at, text }) => [at, text]);
  const reopen = async () => {
    const opened = await device({ ...first, state: () => before });
    return { ...opened, unsent: await opened.start(undefined, storage) };
  };
  await (await reopen()).unsent.flush();
  const again = await reopen();
  expect([texts(again.unsent), again.unsent.draft().text, again.sent, again.unsent.any()]).toEqual([[["m1", "two"]], "", [], true]);
  // The service took none just then: the wording is back in its place.
  again.refuses.set(true);
  await again.unsent.edit("m1", "three", "m", again.unsent.returned()[0]!.id);
  expect([texts(again.unsent), again.sent]).toEqual([[["m1", "three"]], []]);
  const last = await reopen();
  expect(texts(last.unsent)).toEqual([["m1", "three"]]);
  last.unsent.endEdit(last.unsent.returned()[0]!.id);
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
  expect([again.draft().text, again.returned(), again.pending()]).toEqual(["two", [], []]);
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
  expect([next.draft().text, next.draft().research, next.pending().map(({ text }) => text)]).toEqual(["Later", true, []]);
  again.reply("done", "over");
  next.sendDraft("m");
  await settle();
  expect(again.sent).toEqual(["Later (m) as a research"]);
});

test("the computer turned off for a new chat goes with its first message, also after the app was closed", async () => {
  const { start, sent, without, values, secret, state, turnOff } = await device();
  const unsent = await start();
  unsent.write("Draft");
  turnOff();
  unsent.noteComputer(false);
  await unsent.flush();
  // The chat itself was never stored.
  const fresh = (): ChatState => ({ ...state(), conversations: [{ id: "other", title: "", createdAt: 0, updatedAt: 0, messages: [], chosen: {} }], selectedId: "other" });
  const again = await device({ values, secret, state: fresh });
  const next = await again.start();
  expect([next.draft().text, next.withoutComputer()]).toEqual(["Draft", true]);
  next.write("Draft, longer");
  next.sendDraft("m");
  await settle();
  expect([sent, again.sent, again.without]).toEqual([[], ["Draft, longer (m)"], ["Draft, longer"]]);
  expect(without).toEqual([]);

  // One on its way, which nobody has confirmed yet, says nothing of the next new chat.
  const offline = await device();
  const early = await offline.start();
  early.write("On its way");
  offline.turnOff();
  early.noteComputer(false);
  early.sendDraft("m");
  offline.addChat("next");
  offline.state.update((all) => ({ ...all, selectedId: "next" }));
  expect([early.pending().length + offline.sent.length, early.withoutComputer()]).toEqual([0, false]);

  // Turned on again, nothing of that is left.
  const third = await device();
  const last = await third.start();
  third.turnOff();
  last.write("One");
  expect(last.withoutComputer()).toBe(true);
  third.turnOff(false);
  last.noteComputer(true);
  expect(last.withoutComputer()).toBe(false);
  last.sendDraft("m");
  await settle();
  expect([third.sent, third.without]).toEqual([["One (m)"], []]);
});

test("a question sent before the settings were read has what they said then, and nothing that is turned on later", async () => {
  for (const off of [true, false]) {
    const { start, state, online, withComputer } = await device();
    online.set(false);
    const unsent = await start();
    unsent.write("One");
    unsent.sendWhenProven();
    const heard = (computer?: false) => state.update((all) => ({ ...all, settings: { ...all.settings, computer }, history: { ...all.history, settingsHeard: true as const } }));
    heard(off ? false : undefined);
    await settle();
    heard();
    await settle();
    online.set(true);
    await settle();
    expect(withComputer).toEqual(off ? [] : ["One"]);
  }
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

/** Each tab has its own session storage. Only a living page holds an exclusive window lock. */
function browser() {
  const disk = memoryStorage();
  const alone = inTurns();
  const holders = new Map<string, string>();
  const tab = channel();
  const recover: NonNullable<ChatStorage["recover"]> = (key, work, ifFree) => alone(key, () => alone(`recover/${key}`, work, ifFree), ifFree);
  const session = (previous: readonly string[] = []) => ({
    previous: () => previous,
    async open(more: Partial<ChatStorage> = {}, lifetime = new AbortController(), client: string = crypto.randomUUID(), ready = Promise.resolve()) {
      const storage: ChatStorage = {
        ...disk, recover, holder: async (key) => holders.get(key),
        alone: (key, work, ifFree) => alone(key, async () => {
          holders.set(key, client);
          try { await work(); } finally { holders.delete(key); }
        }, ifFree),
        ...more,
      };
      return (await device()).start(ready.then(() => storage), undefined, lifetime, undefined, {
        ...tab(), remember(id, keep) {
          const before = previous;
          previous = [id, ...keep ?? before];
          return before;
        },
      });
    },
  });
  return { disk, recover, session };
}

test("a second reload before the first read finishes still finds the draft and retires both old page ids", async () => {
  const { disk, session } = browser();
  const tab = session();
  const first = await tab.open();
  first.write("typed");
  await first.close();
  const reading = gate();
  const life = new AbortController();
  const interrupted = await tab.open({ heads: async () => { await reading.passed; return disk.heads(); } }, life);
  life.abort();
  reading.open();
  await interrupted.flush();
  for (let n = 0; n < 2; n++) {
    const page = await tab.open();
    await page.flush();
    expect([page.draft().text, (await itemsOn(disk)).drafts, tab.previous().length]).toEqual(["typed", ["typed"], 1]);
    await page.close();
  }
});

test("a fresh tab reloaded before its first read still recovers closed drafts", async () => {
  const { disk, session } = browser();
  const closed = await session().open();
  closed.write("closed");
  await closed.close();

  const tab = session();
  const reading = gate();
  const life = new AbortController();
  const interrupted = await tab.open({ heads: async () => { await reading.passed; return disk.heads(); } }, life);
  life.abort();
  reading.open();
  await interrupted.flush();

  const again = await tab.open();
  await again.flush();
  expect([again.draft().text, again.waiting(), tab.previous().length]).toEqual(["closed", [], 1]);
  await again.close();
  const fresh = await session().open();
  expect(fresh.draft().text).toBe("closed");
});

test("reopening chats on the same page waits for its final write", async () => {
  const { disk, session } = browser();
  const tab = session();
  const life = new AbortController();
  const saving = gate();
  const first = await tab.open({ write: async (record) => { await saving.passed; await disk.write(record); } }, life, "same");
  first.write("last words");
  life.abort();
  const next = await tab.open({}, undefined, "same");
  saving.open();
  await first.flush();
  await settle();
  await next.flush();
  expect([next.draft().text, next.waiting(), tab.previous().length]).toEqual(["last words", [], 1]);
});

test("a fresh tab recovers a closed draft after another tab releases its recovery lock", async () => {
  const { recover, session } = browser();
  const closed = await session().open();
  closed.write("closed");
  await closed.close();
  const reading = gate();
  const reload = await session(["gone"]).open({
    recover: (key, work, ifFree) => recover(key, async () => {
      if (key !== "window/gone") await reading.passed;
      await work();
    }, ifFree),
  });
  const tab = session();
  const fresh = await tab.open();
  reading.open();
  await reload.flush();
  await settle();
  await fresh.flush();
  expect([reload.draft().text, fresh.draft().text, tab.previous().length]).toEqual(["", "closed", 1]);
});

test("a failed join keeps all three page ids until a reload saves the words and pictures together", async () => {
  const { disk, session } = browser();
  const originals = [];
  const images = ["one", "two", "three"].map((id) => ({ ...picture, id, dataUrl: picture.dataUrl + id }));
  for (const image of images) {
    const page = await session().open();
    page.writeDraft((draft) => ({ ...draft, text: image.id, attachments: [image] }));
    await page.flush();
    originals.push(page);
  }
  for (const page of originals) await page.close();
  const tab = session();
  const full = await tab.open({ write: async () => { throw new Error("Full"); } });
  const joined = "one\n\ntwo\n\nthree";
  expect([full.draft().text, (await itemsOn(disk)).drafts, tab.previous().length]).toEqual([joined, ["one", "two", "three"], 4]);
  await full.close();
  const retry = await tab.open();
  await retry.flush();
  expect([retry.draft().text, retry.draft().attachments, (await itemsOn(disk)).drafts, tab.previous().length]).toEqual([joined, images, [joined], 1]);
});

test("a tab remembers words typed and closed before storage opens", async () => {
  const { session } = browser();
  const tab = session(["before"]);
  const opening = gate();
  const life = new AbortController();
  const first = await tab.open({}, life, "same", opening.passed);
  first.write("early");
  life.abort();
  opening.open();
  await first.flush();
  const next = await tab.open();
  expect([next.draft().text, tab.previous().length]).toEqual(["early", 1]);
});

test("each tab recovers its own text and picture on a single or simultaneous reload", async () => {
  const { session } = browser();
  const red = session();
  const a = await red.open();
  const first = { text: "red", attachments: [picture] };
  a.writeDraft((draft) => ({ ...draft, ...first }));
  await a.flush();
  // Duplicating a tab copies its session storage, but the original is still open.
  const blue = session(red.previous());
  const b = await blue.open();
  expect(b.draft().text).toBe("");
  const second = { text: "blue", attachments: [{ ...picture, id: "blue", dataUrl: "data:image/png;base64,BB" }] };
  b.writeDraft((draft) => ({ ...draft, ...second }));
  await b.flush();

  const shown = (page: typeof a) => [page.draft().text, page.draft().attachments, page.waiting()];
  const expected = [[first.text, first.attachments, []], [second.text, second.attachments, []]];
  await a.close();
  const again = await red.open();
  expect([shown(again), shown(b)]).toEqual(expected);
  await Promise.all([again.close(), b.close()]);
  const [left, right] = await Promise.all([red.open(), blue.open()]);
  expect([shown(left), shown(right)]).toEqual(expected);
  await left.close();
  const recovered = await session().open();
  expect([shown(recovered), shown(right)]).toEqual(expected);
});

test("two questions survive a reload mid-answer with another chat open in the first tab", async () => {
  const disk = Promise.resolve(locked());
  const tab = channel();
  const [a, b] = [await device(), await device()];
  a.addChat("other");
  a.state.update((state) => ({ ...state, selectedId: "other" }));
  const first = await a.start(disk, undefined, undefined, undefined, tab());
  const second = await b.start(disk, undefined, undefined, undefined, tab());
  second.write("one");
  second.sendDraft("m");
  await settle();
  second.queueUp("two", "three");
  await second.close();

  const reload = await device(b);
  const page = await reload.start(disk, undefined, undefined, undefined, tab());
  expect(page.waiting()).toEqual(["two", "three"]);
  reload.end();
  await settle();
  expect([reload.sent, page.waiting()]).toEqual([["two (m)"], ["three"]]);
  reload.end();
  await settle();
  await first.close();
  expect([a.sent, b.sent, reload.sent, page.waiting()]).toEqual([[], ["one (m)"], ["two (m)", "three (m)"], []]);
});

test("an older completed reply in the other tab cannot take a queue from a reload", async () => {
  const disk = Promise.resolve(locked());
  const tab = channel();
  const a = await device();
  a.engine.send({ text: "earlier" }, "m");
  a.end();
  const b = await device(a);
  a.addChat("other");
  a.state.update((state) => ({ ...state, selectedId: "other" }));
  const first = await a.start(disk, undefined, undefined, undefined, tab());
  const second = await b.start(disk, undefined, undefined, undefined, tab());
  b.engine.send({ text: "one" }, "m");
  second.queueUp("two");
  await second.close();
  const reload = await device(b);
  const page = await reload.start(disk, undefined, undefined, undefined, tab());
  expect(page.waiting()).toEqual(["two"]);
  await first.close();
});

test("on a fresh start a queue behind a first question that never arrived is still recoverable", async () => {
  const disk = Promise.resolve(locked());
  const tab = channel();
  const first = await (await device()).start(disk, undefined, undefined, undefined, tab());
  first.write("one");
  first.sendDraft("m");
  await settle();
  first.queueUp("two");
  await first.close();
  const app = await device();
  app.state.update((all) => ({ ...all, selectedId: "new-chat", conversations: all.conversations.map((chat) => ({ ...chat, id: "new-chat" })) }));
  const page = await app.start(disk, undefined, undefined, undefined, tab());
  expect([page.waiting(), app.sent]).toEqual([["two"], []]);
});

test("the other tab follows a closed tab's queue offline and sends it once on reconnect without switching chats", async () => {
  const disk = Promise.resolve(locked());
  const tab = channel();
  const b = await device();
  b.engine.send({ text: "one" }, "m");
  const a = await device(b);
  a.addChat("other");
  a.state.update((state) => ({ ...state, selectedId: "other" }));
  const first = await a.start(disk, undefined, undefined, undefined, tab());
  const second = await b.start(disk, undefined, undefined, undefined, tab());
  second.write("two");
  second.enqueueDraft("chosen");
  second.queueUp("three");
  a.online.set(false);
  await second.close();
  expect(a.woken.at(-1)).toBe(true);
  a.end();
  await settle();
  expect(a.sent).toEqual([]);
  a.online.set(true);
  await settle();
  expect(a.sent).toEqual(["two (chosen)"]);
  a.end();
  await settle();
  expect([a.state().selectedId, a.sent, first.waiting()]).toEqual(["other", ["two (chosen)", "three (m)"], []]);
});

test("after sleep only the original device sends the queue for the original reply, even if the chat moved or its computer changed", async () => {
  for (const change of ["none", "computer", "project", "reply"]) {
    const phone = await device();
    phone.engine.send({ text: "one" }, "m");
    const page = await phone.start();
    page.queueUp("two");
    await page.close();
    phone.end();
    const other = await device();
    other.state.set(phone.state());
    await other.start();
    expect(other.sent).toEqual([]);
    const back = await device(phone);
    if (change === "computer") back.turnOff();
    if (change === "project") back.state.update((state) => ({ ...state, conversations: state.conversations.map((chat) => ({ ...chat, project: "elsewhere" })) }));
    if (change === "reply") back.reply("done", "over", { id: "another" });
    const awake = await back.start();
    expect([back.sent, back.withComputer, awake.waiting()]).toEqual(change === "reply" ? [[], [], ["two"]] : [["two (m)"], ["two"], []]);
  }
});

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
  const items = (await disk.heads()).flatMap(({ chat, data }) => chat.startsWith("item-") ? [decode<Unsent & { window: string }>(data)] : []).sort((a, b) => a.order - b.order);
  const textsOf = (state: Unsent["state"]) => items.filter((item) => item.state === state).map(({ text }) => text);
  return { drafts: textsOf("draft"), waiting: textsOf("waiting"), sending: textsOf("sending"), items };
};

test("editing the first of two restored messages with the same order keeps it first when sending", async () => {
  for (const offline of [false, true]) {
    const disk = locked();
    for (const text of ["one", "two"]) {
      const item = { id: text, window: "closed", state: "waiting", place: "new", chat: "previous", held: true, order: 0, model: "m", text, attachments: [] };
      await disk.write({ chat: `item-${text}`, id: `item-${text}`, revision: 1, data: encode(item) });
    }
    const app = await device();
    const storage = memoryStorage();
    const page = await app.start(Promise.resolve(disk), offline ? { ...storage, record: unanswered } : storage);
    const [first, second] = page.queue();
    if (!first || !second) throw new Error("Both messages should be waiting.");
    page.changeQueued(first.id, "changed");
    expect(page.waiting()).toEqual(["changed", second.text]);
    if (!offline) {
      page.sendQueued();
      await settle();
      expect(app.sent).toEqual(["changed (m)"]);
    }
  }
});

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

test("of two windows each shows, changes and removes only its own messages", async () => {
  const { opened, read } = await saved({ sending: [], queue: [{ id: "q", model: "m", text: "q", attachments: [] }] });
  const a = await (await device()).start(opened);
  const b = await (await device()).start(opened);
  b.queueUp("second");
  b.write("new draft");
  await b.flush();
  expect([a.waiting(), b.waiting(), a.draft().text]).toEqual([["q"], ["second"], ""]);
  // Not even by its id.
  b.changeQueued("q", "theirs");
  b.removeQueued("q");
  a.changeQueued("q", "edited");
  await Promise.all([a.flush(), b.flush()]);
  const { drafts, waiting } = await read();
  expect([drafts, waiting.sort()]).toEqual([["new draft"], ["edited", "second"]]);
  await a.close();
  expect(b.waiting().sort()).toEqual(["edited", "second"]);
});

test("closing before the device has opened writes what was typed, and leaves the rest to the next window", async () => {
  const { disk, read } = await saved({ text: "old" });
  let open = () => {};
  const lifetime = new AbortController();
  const page = await (await device()).start(new Promise((resolve) => { open = () => resolve(disk); }), { ...memoryStorage(), record: unanswered }, lifetime);
  page.write("typed");
  lifetime.abort();
  const closing = page.flush();
  open();
  expect(await Promise.race([closing.then(() => "saved"), settle().then(() => "stalled")])).toBe("saved");
  expect((await read()).drafts).toEqual(["typed"]);
  const next = await (await device()).start(Promise.resolve(disk), { ...memoryStorage(), record: unanswered });
  expect([next.draft().text, next.waiting(), next.pending().map(({ text }) => text)]).toEqual(["old\n\ntyped", [], ["earlier"]]);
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
  expect([(await read()).items, page.draft().text, page.returned()]).toEqual([[], "", []]);
});

test("deleting an original in one window also removes the edit of it that another one has", async () => {
  const disk = locked();
  const tab = channel();
  const open = async () => (await device()).start(Promise.resolve(disk), { ...memoryStorage(), record: unanswered }, undefined, undefined, tab());
  const old = await open();
  const { read } = await saved({ text: "keep", sending: [{ ...earlier, edits: "original" }] }, "chat", disk);
  const other = await open();
  expect([old.pending(), other.pending().length]).toEqual([[], 1]);
  await old.erase(["original"]);
  await other.flush();
  expect([(await read()).drafts, (await read()).sending, other.pending()]).toEqual([["keep"], [], []]);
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

for (const way of ["sent", "queued"]) test(`a message on its way shows only in the window that sent it, and in another one once that is closed: ${way}`, async () => {
  for (const arrives of [true, false]) {
    const disk = locked();
    const service = memoryStorage();
    const first = await (await device()).start(Promise.resolve(disk), service);
    first.write("question");
    if (way === "sent") first.sendDraft("m");
    else { first.enqueueDraft("m"); first.sendQueued(); }
    await settle();
    const second = await (await device()).start(Promise.resolve(disk), service);
    expect([second.pending(), second.waiting(), second.draft().text]).toEqual([[], [], ""]);
    if (arrives) await service.write(receipt((await itemsOn(disk)).items[0]!.id));
    await first.close();
    expect([second.pending().map(({ text, missing }) => [text, missing]), second.waiting()]).toEqual([arrives ? [] : [["question", true]], []]);
    await second.flush();
    expect((await itemsOn(disk)).items.length).toBe(arrives ? 0 : 1);
  }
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
  // Both stay drafts. Opening again must not add the older words twice.
  const last = await open();
  expect([last.draft().text.split("\n\n").sort(), last.waiting()]).toEqual([["second", "third"], []]);
  await last.close();
  const again = await open();
  expect([again.draft().text, again.waiting()]).toEqual([last.draft().text, []]);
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

test("an edit on its way in one window is offered in another only once that is closed", async () => {
  const disk = locked();
  const open = await withOriginal(disk);
  const first = await open();
  await first.page.edit("m1", "two", "m");
  const second = await open();
  expect([second.page.returned(), second.page.pending()]).toEqual([[], []]);
  await first.page.close();
  expect(second.page.returned()[0]?.text).toBe("two");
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

test("what was not sent is offered by one of two windows, and its words are in one draft", async () => {
  const { opened, read } = await saved();
  const tab = channel();
  const open = async () => (await device()).start(opened, undefined, undefined, undefined, tab());
  const pages = [await open(), await open()] as const;
  await Promise.all(pages.map((page) => page.takeBack(earlier.id)));
  await Promise.all(pages.map((page) => page.flush()));
  expect([pages.map((page) => page.draft().text), pages.flatMap((page) => page.pending())]).toEqual([["earlier", ""], []]);
  expect([(await read()).drafts, (await read()).sending]).toEqual([["earlier"], []]);
  // Nor is it offered by the one that goes on with that draft.
  await pages[0].close();
  expect([pages[1].draft().text, pages[1].pending()]).toEqual(["earlier", []]);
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
test("a waiting message goes although it cannot be noted, as no other window has it, and does not go again after a restart", async () => {
  const { disk, now, opened } = troubled();
  await saved({ sending: [], queue: [{ id: "q", model: "m", text: "queued", attachments: [] }] }, "chat", disk);
  const app = await device();
  app.engine.send({ text: "before", id: "before" }, "m");
  app.end();
  app.sent.length = 0;
  const service = memoryStorage();
  const page = await app.start(opened, service);
  await page.flush();
  now.trouble = "fails";
  page.sendQueued();
  await settle();
  expect([app.sent, page.waiting(), page.lasting()]).toEqual([["queued (m)"], [], false]);
  await service.write(receipt("q"));
  await page.close();
  expect((await itemsOn(disk)).waiting).toEqual(["queued"]);
  const later = await device();
  later.engine.send({ text: "before", id: "before" }, "m");
  const again = await later.start(Promise.resolve(disk), service);
  expect([again.waiting(), (await itemsOn(disk)).items]).toEqual([[], []]);
});

test("what took in another message does not go while that cannot be noted, as the other one would come back", async () => {
  const { disk, now, opened } = troubled();
  await saved({}, "chat", disk);
  const app = await device();
  const page = await app.start(opened);
  await page.flush();
  now.trouble = "fails";
  await page.takeBack(earlier.id);
  page.sendDraft("m");
  await settle();
  expect([app.sent, page.waiting()]).toEqual([[], ["earlier"]]);
  now.trouble = undefined;
  page.sendQueued();
  await settle();
  expect([app.sent, page.waiting()]).toEqual([["earlier (m)"], []]);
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

test("a request of a closed window that arrives late takes only its own words away", async () => {
  const { disk, now, opened } = troubled();
  const sender = await device();
  sender.engine.send({ text: "before", id: "before" }, "m");
  sender.end();
  const first = await sender.start(opened);
  first.queueUp("old", "same");
  await first.flush();
  now.trouble = "fails";
  first.sendQueued();
  await settle();
  await first.close();
  const other = await device();
  other.add({ role: "user", id: "before", parentId: null, createdAt: 0, parts: [{ type: "text", text: "before" }] });
  const second = await other.start(Promise.resolve(disk));
  const [old, same] = second.queue();
  expect([second.waiting(), second.pending()]).toEqual([["old", "same"], []]);
  // The service did not have it, and then it came.
  second.changeQueued(old!.id, "rewrite");
  for (const { id, text } of [old!, same!]) other.add({ role: "user", id, parentId: null, createdAt: 0, parts: [{ type: "text", text }] });
  await settle();
  expect(second.queue().map(({ text, held }) => [text, held])).toEqual([["rewrite", true]]);
  await second.close();
  expect((await itemsOn(disk)).items.map(({ text }) => text)).toEqual(["rewrite"]);
});

test("a message that never arrived stays on the device until its new wording is written there", async () => {
  const disk = locked();
  const app = await device();
  const full = { now: false };
  const page = await app.start(Promise.resolve({ ...disk, write: async (record) => { if (full.now) throw new Error("No room"); await disk.write(record); } }));
  page.write("one");
  page.sendDraft("m");
  await settle();
  app.reply("error", "over");
  full.now = true;
  const { id } = app.state().conversations[0]!.messages[0]!;
  await page.edit(id, "two", "m");
  expect([(await itemsOn(disk)).items.map(({ text }) => text), app.sent]).toEqual([["one"], ["one (m)"]]);
  full.now = false;
  await page.flush();
  expect((await itemsOn(disk)).items.map(({ text }) => text)).toEqual(["two"]);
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
  expect([next.draft().text, next.waiting(), (await itemsOn(disk)).drafts]).toEqual(["Three\n\nOne", ["Two"], ["Three\n\nOne"]]);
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
  const [{ id }] = (await itemsOn(shared)).items as unknown as [Unsent];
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

/** Opens windows of one chat with an original, whose edits are kept on this device. */
async function withOriginal(disk: ChatStorage) {
  const service = memoryStorage();
  const original: Message = { role: "user", id: "m1", parentId: null, createdAt: 0, parts: [{ type: "text", text: "one" }] };
  await service.write({ chat: "chat", id: "m1", revision: 1, data: encodeMessage(original) });
  const tab = channel();
  return async () => {
    const app = await device();
    app.add(original);
    return { app, service, page: await app.start(Promise.resolve(disk), service, undefined, undefined, tab()) };
  };
}

test("an edit that came back is offered by one of two windows, sent once, and no other window can lose its newer words", async () => {
  const disk = locked();
  const open = await withOriginal(disk);
  const before = await open();
  await before.page.edit("m1", "Rolls", "m");
  await before.page.close();
  const [a, b] = [await open(), await open()];
  expect([a, b].map(({ page }) => page.returned()[0]?.text)).toEqual(["Rolls", undefined]);
  // Given up where it does not show, and sent anew where it does, without a receipt.
  const [{ id: rolls }] = a.page.returned() as [ReturnedEdit];
  b.page.endEdit(rolls);
  await a.page.edit("m1", "Croissants", "m", rolls);
  expect([a.app.sent, b.app.sent]).toEqual([["Croissants for m1"], []]);
  await a.page.close();
  expect(b.page.returned()[0]?.text).toBe("Croissants");
  await b.page.close();
  const c = await open();
  expect([c.page.returned()[0]?.text, (await itemsOn(disk)).items.map(({ text }) => text)]).toEqual(["Croissants", ["Croissants"]]);
  // And once it arrives it is over everywhere.
  const { id } = (await itemsOn(disk)).items[0]!;
  await c.service.write({ chat: "chat", id, revision: 1, data: encodeMessage({ role: "user", id, parentId: null, createdAt: 0, parts: [{ type: "text", text: "Croissants" }] }) });
  c.app.online.set(false);
  c.app.online.set(true);
  await settle();
  expect([c.page.returned(), (await itemsOn(disk)).items]).toEqual([[], []]);
});

test("an edit that comes from a closed window while another one is written for the same message stays beside that", async () => {
  const disk = locked();
  const tab = await withOriginal(disk);
  const a = await tab();
  await a.page.edit("m1", "Rolls", "m");
  const b = await tab();
  await a.page.close();
  await b.page.edit("m1", "Croissants", "m");
  await settle();
  expect([b.app.sent, b.page.returned()[0]?.text, (await itemsOn(disk)).items.map(({ text }) => text)]).toEqual([["Croissants for m1"], "Rolls", ["Rolls", "Croissants"]]);
});

test("of several edits of one message that came back, Cancel and Send act on the one whose words show, and the next one follows", async () => {
  for (const way of ["sent", "given up"]) {
    const disk = locked();
    const tab = await withOriginal(disk);
    const first = await tab();
    await first.page.edit("m1", "Rolls", "m");
    await first.page.close();
    const { app, page } = await tab();
    const edits = createEdits((isSent, returned) => { if (returned && !isSent) page.endEdit(returned); });
    const show = () => { edits.bringBack(page.returned()); return Object.fromEntries(page.returned().map(({ at }) => [at, edits.text(at)])); };
    expect(show()).toEqual({ m1: "Rolls" });
    edits.write("m1", "Rolls, please");
    // Another one comes from a window that closes.
    const other = await tab();
    await other.page.edit("m1", "Croissants", "m");
    await other.page.close();
    await settle();
    expect([page.returned().map(({ text }) => text), show()]).toEqual([["Rolls", "Croissants"], { m1: "Rolls, please" }]);
    const again = edits.returned("m1");
    edits.end("m1", way === "sent");
    if (way === "sent") await page.edit("m1", "Rolls, please", "m", again);
    await page.flush();
    // What was sent is another version, and the field is where the page shows one.
    const at = way === "sent" ? app.state().conversations[0]!.messages.at(-1)!.id : "m1";
    expect([app.sent, show(), (await itemsOn(disk)).items.map(({ text }) => text)]).toEqual(way === "sent"
      ? [["Rolls, please for m1"], { [at]: "Croissants" }, ["Croissants", "Rolls, please"]] : [[], { m1: "Croissants" }, ["Croissants"]]);
  }
});

test("the Ask window can ask again in its chat without taking the new chat's draft", async () => {
  const app = await device();
  const page = await app.start();
  page.write("half a thought");
  app.addChat("ask");
  page.sendTo("ask", "how tall?", "m");
  await settle();
  expect(page.draft().text).toBe("half a thought");
  app.end();
  page.sendTo("ask", "how wide?", "m");
  await settle();
  expect([app.sent, page.draft().text]).toEqual([["how tall? (m)", "how wide? (m)"], "half a thought"]);
});

test("after a crash before the Ask chat arrived its question comes back beside the new chat's draft", async () => {
  const disk = locked();
  const app = await device();
  const page = await app.start(Promise.resolve(disk));
  page.write("half a thought");
  await page.flush();
  app.addChat("ask");
  page.sendTo("ask", "how tall?", "m");
  await settle();
  expect(app.sent).toEqual(["how tall? (m)"]);
  // The process died without closing the page. Its locks are gone and the service has no such chat.
  const again = await device();
  const next = await again.start(Promise.resolve(locked(disk)));
  expect(next.pending().map(({ text, missing }) => [text, missing])).toEqual([["how tall?", true]]);
  expect([next.draft().text, next.waiting(), again.sent]).toEqual(["half a thought", [], []]);
});

test("if the connection ends while the first Ask question is being saved it waits on the new chat page", async () => {
  const app = await device();
  const page = await app.start();
  page.write("half a thought");
  app.addChat("ask");
  expect(page.sendTo("ask", "how tall?", "m")).toBe(true);
  app.online.set(false);
  await settle();
  expect([page.waiting(), page.draft().text]).toEqual([["how tall?"], "half a thought"]);
  app.online.set(true);
  await settle();
  expect([app.sent, page.waiting()]).toEqual([[], ["how tall?"]]);
});

test("what the Ask window sends beside the draft is this window's, like all else", async () => {
  const disk = locked();
  const tab = channel();
  const service = memoryStorage();
  const [a, b] = [await device(), await device()];
  const first = await a.start(Promise.resolve(disk), service, undefined, undefined, tab());
  first.sendTo("chat", "question", "m");
  await settle();
  first.write("words in the field");
  const second = await b.start(Promise.resolve(disk), service, undefined, undefined, tab());
  await first.flush();
  await settle();
  const owners = new Set((await itemsOn(disk)).items.map(({ window }) => window));
  expect([a.sent, second.pending(), second.draft().text, first.draft().text, owners.size, [...owners][0]?.length]).toEqual([["question (m)"], [], "", "words in the field", 1, 36]);
});

test("a queue that is changed offline beside the window that sends it goes once", async () => {
  const disk = locked();
  const service = memoryStorage();
  const [sender, other] = [await device(), await device()];
  for (const { engine, reply } of [sender, other]) { engine.send({ text: "before", id: "before" }, "m"); reply("stopped", "over"); }
  const first = await sender.start(Promise.resolve(disk), service);
  first.queueUp("Only once");
  await first.flush();
  const { id } = first.queue()[0]!;
  other.online.set(false);
  const second = await other.start(Promise.resolve(disk), service);
  expect(second.waiting()).toEqual([]);
  first.sendQueued();
  await settle();
  // Saved unchanged, where it does not show. Then it comes back online and reloads during the reply.
  second.changeQueued(id, "Only once");
  await second.close();
  other.online.set(true);
  const third = await other.start(Promise.resolve(disk), service);
  other.engine.send({ text: "reply", id: "reply" }, "m");
  await service.write(receipt(id));
  first.noteStored(id);
  await first.close();
  other.end();
  await settle();
  expect([sender.sent, other.sent, third.waiting(), (await itemsOn(disk)).items]).toEqual([["before (m)", "Only once (m)"], ["before (m)", "reply (m)"], [], []]);
});

test("a window that closes while it takes over frees the lock, and another one goes on", async () => {
  const disk = locked();
  const tab = channel();
  const open = async (opened: ChatStorage = disk) => (await device()).start(Promise.resolve(opened), undefined, undefined, undefined, tab());
  const first = await open();
  first.write("after");
  await first.flush();
  const { window } = (await itemsOn(disk)).items[0]!;
  const reading = gate();
  let slow = false;
  const next = await open({ ...disk, heads: async () => { if (slow) await reading.passed; return disk.heads(); } });
  slow = true;
  await first.close();
  await next.close();
  let free = false;
  await disk.alone!(`window/${window}`, async () => { free = true; }, true);
  reading.open();
  const last = await open();
  expect([free, last.draft().text, (await itemsOn(disk)).drafts]).toEqual([true, "after", ["after"]]);
});

test("while one window still writes down what it took over, no other window takes it", async () => {
  const disk = locked();
  const tab = channel();
  const open = async (opened: ChatStorage = disk) => (await device()).start(Promise.resolve(opened), undefined, undefined, undefined, tab());
  const first = await open();
  first.write("after");
  await first.flush();
  const writing = gate();
  const second = await open({ ...disk, write: async (record) => { await writing.passed; return disk.write(record); } });
  const third = await open();
  await settle();
  await first.close();
  await settle();
  await settle();
  const during = [second.draft().text, third.draft().text];
  writing.open();
  await second.flush();
  await settle();
  expect([during, second.draft().text, third.draft().text, (await itemsOn(disk)).drafts]).toEqual([["after", ""], "after", "", ["after"]]);
});

test("a changed waiting message stays until noted, with a warning only if the write fails", async () => {
  for (const trouble of ["fails", "hangs"] as const) {
    const { disk, now, opened } = troubled();
    const app = await device();
    app.engine.send({ text: "before", id: "before" }, "m");
    app.end();
    let told = 0;
    const page = await app.start(opened, undefined, undefined, () => { told += 1; });
    page.queueUp("old");
    await page.flush();
    const { id } = page.queue()[0]!;
    now.trouble = trouble;
    page.changeQueued(id, "new");
    page.sendQueued();
    await waitFor(trouble === "fails" ? 20 : 2100);
    expect([app.sent, page.waiting(), (await itemsOn(disk)).waiting]).toEqual([["before (m)"], ["new"], ["old"]]);
    expect([told, page.lasting()]).toEqual(trouble === "fails" ? [1, false] : [0, undefined]);
    if (trouble === "hangs") { expect(page.hold()).toBe("saving"); continue; }
    now.trouble = undefined;
    page.sendQueued();
    await settle();
    expect(app.sent).toEqual(["before (m)", "new (m)"]);
  }
}, 6000);

test("a new message can go while storage is slow without a false warning", async () => {
  const { now, opened } = troubled();
  const app = await device();
  let told = 0;
  const page = await app.start(opened, undefined, undefined, () => { told += 1; });
  now.trouble = "hangs";
  page.write("hello");
  page.sendDraft("m");
  await settle();
  expect([app.sent, told]).toEqual([[], 0]);
  await waitFor(2100);
  expect([app.sent, told]).toEqual([["hello (m)"], 0]);
}, 6000);

test("a slow startup read and a slow draft write both finish without a storage warning", async () => {
  const slow = gate();
  let warnings = 0;
  const warn = () => { warnings++; };
  const { disk } = await saved({ text: "saved", sending: [] });
  const reading = await (await device()).start(Promise.resolve({ ...disk, heads: async () => {
    await slow.passed;
    return disk.heads();
  } }), undefined, undefined, warn);
  const other = locked();
  const writing = await (await device()).start(Promise.resolve({ ...other, write: async (record) => {
    await slow.passed;
    await other.write(record);
  } }), undefined, undefined, warn);
  writing.write("typed");
  const savedBoth = Promise.all([reading.flush(), writing.flush()]);
  await waitFor(2100);
  expect([warnings, reading.lasting(), writing.lasting()]).toEqual([0, undefined, undefined]);
  slow.open();
  await savedBoth;
  expect([warnings, reading.draft().text, (await itemsOn(other)).drafts]).toEqual([0, "saved", ["typed"]]);
}, 6000);

test("a picture that could not be read while a window went on with it stays with the words, wherever they go", async () => {
  for (const way of ["into the field", "before what was typed", "other words"]) {
    const disk = locked();
    const first = await (await device()).start(Promise.resolve(disk));
    first.writeDraft((draft) => ({ ...draft, text: "look", attachments: [picture] }));
    if (way === "into the field") first.sendDraft("m");
    if (way === "other words") first.enqueueDraft("m");
    await settle();
    await first.close();
    let fails = true;
    const opening = gate();
    const app = await device();
    // While nobody knows whether it arrived, other words get another id.
    const service = way === "other words" ? { ...memoryStorage(), record: unanswered } : undefined;
    const page = await app.start(opening.passed.then(() => ({ ...disk, readBlob: async (chat: string, id: string) => { if (fails) throw new Error("Busy"); return disk.readBlob(chat, id); } })), service);
    if (way === "before what was typed") page.write("typed");
    opening.open();
    await settle();
    if (way === "into the field") await page.takeBack(page.pending()[0]!.id);
    if (way === "other words") page.changeQueued(page.queue()[0]!.id, "see");
    await page.flush();
    // Nothing that has it goes before the new record has it too. The new words are kept meanwhile.
    const during = (await itemsOn(disk)).items.map(({ text }) => text).sort();
    fails = false;
    await page.flush();
    await page.close();
    const last = await (await device()).start(Promise.resolve(disk));
    const shown = way === "other words" ? last.queue()[0]! : last.draft();
    const text = { "into the field": "look", "before what was typed": "look\n\ntyped", "other words": "see" }[way];
    expect([way, during, shown.text, shown.attachments, (await itemsOn(disk)).items.length]).toEqual([way, ["look", text].sort(), text, [picture], 1]);
  }
});

test("a field that was emptied takes along what it had taken in, also when a draft comes from a window that closed", async () => {
  const { disk, opened } = await saved({}, "chat");
  const tab = channel();
  const closing = await (await device()).start(opened, undefined, undefined, undefined, tab());
  const page = await (await device()).start(opened, undefined, undefined, undefined, tab());
  const [first, second] = closing.pending().length ? [closing, page] : [page, closing];
  second.write("from the other window");
  await second.flush();
  await first.takeBack(earlier.id);
  // Emptied before it was written once.
  first.write("");
  await second.close();
  await settle();
  expect(first.draft().text).toBe("from the other window");
  await first.close();
  const last = await (await device()).start(opened);
  expect([last.draft().text, last.waiting(), last.pending(), (await itemsOn(disk)).items.map(({ text }) => text)]).toEqual(["from the other window", [], [], ["from the other window"]]);
});

test("a late write of a page that lost its lock does not replace a draft that was written anew", async () => {
  const disk = locked();
  const [lost, late, writing] = [gate(), gate(), gate()];
  let slow = false;
  const first = await (await device()).start(Promise.resolve({
    ...disk, alone: (name, work, ifFree) => disk.alone!(name, () => Promise.race([work(), lost.passed]), ifFree),
    write: async (record) => { if (slow) { writing.open(); await late.passed; } await disk.write(record); },
  }));
  first.write("old");
  await first.flush();
  slow = true;
  first.write("old and late");
  const written = first.flush();
  await writing.passed;
  lost.open();
  await settle();
  const second = await (await device()).start(Promise.resolve(disk));
  second.write("");
  await second.flush();
  second.write("new question");
  await second.flush();
  late.open();
  await written;
  expect([second.draft().text, (await itemsOn(disk)).drafts]).toEqual(["new question", ["new question"]]);
});

test("words that a closed window could not write in time are there for the next one, and no lock stays", async () => {
  const disk = locked();
  const slow = gate();
  let waits = false;
  const end = new AbortController();
  const first = await (await device()).start(Promise.resolve({ ...disk, write: async (record) => { if (waits) await slow.passed; await disk.write(record); } }), undefined, end);
  first.write("saved");
  await first.flush();
  waits = true;
  first.write("saved and more");
  end.abort();
  const next = await (await device()).start(Promise.resolve(disk));
  await waitFor(2100);
  expect(next.draft().text).toBe("saved");
  slow.open();
  await waitFor(100);
  await next.close();
  const last = await (await device()).start(Promise.resolve(disk));
  expect([last.draft().text.split("\n\n").sort(), last.waiting()]).toEqual([["saved", "saved and more"], []]);
}, 6000);

test("what was sent during a reply goes after it, and not an older draft that came from a closed window meanwhile", async () => {
  const disk = locked();
  const tab = channel();
  const [there, app] = [await device(), await device()];
  for (const { engine } of [there, app]) engine.send({ text: "before", id: "before" }, "m");
  const other = await there.start(Promise.resolve(disk), undefined, undefined, undefined, tab());
  const page = await app.start(Promise.resolve(disk), undefined, undefined, undefined, tab());
  other.write("never asked for");
  await waitFor(5);
  page.queueUp("now");
  page.write("still written");
  app.engine.stop = () => app.reply("stopped", "cancelling");
  page.sendQueued();
  await other.close();
  await settle();
  const waiting = page.waiting();
  app.reply("stopped", "over");
  await settle();
  expect([waiting, app.sent, page.waiting()]).toEqual([["now"], ["before (m)", "now (m)"], []]);
  // Nor when the one that was chosen is gone by then.
  app.end();
  page.sendQueued("gone");
  await settle();
  expect([app.sent.length, page.waiting(), page.draft().text]).toEqual([2, [], "never asked for\n\nstill written"]);
});

test("a message whose write fails while another one takes it in stays until that one is written", async () => {
  const { disk } = await saved({}, "chat");
  const [failing, answered] = [gate(), gate()];
  const page = await (await device()).start(Promise.resolve({ ...disk, write: async (record) => {
    // The old record is turned over first.
    if (decode<Unsent & { window: string }>(record.data).window === "old") return disk.write(record);
    failing.open();
    await answered.passed;
    throw new Error("Full");
  } }));
  await failing.passed;
  await page.takeBack(earlier.id);
  answered.open();
  await settle();
  await page.flush();
  await page.flush();
  expect([page.draft().text, (await itemsOn(disk)).items.map(({ text }) => text)]).toEqual(["earlier", ["earlier"]]);
});

test("words that arrived do not come back from a message that they were taken from, when that cannot be removed", async () => {
  const disk = locked();
  // A window was cut off after it had written the one and before it removed the other, which another closed window had.
  const taken = { id: "taken", state: "draft", place: "chat", chat: "chat", order: 1, text: "one", attachments: [], window: "a" };
  await disk.write({ chat: "item-taken", id: "item-taken", revision: 1, data: encode(taken) });
  await disk.write({ chat: "item-both", id: "item-both", revision: 1, data: encode({ ...taken, id: "both", state: "sending", text: "one\n\ntwo", window: "b", replaces: [{ id: "taken", chat: "chat", text: "one", files: [] }] }) });
  const service = memoryStorage();
  await service.write(receipt("both"));
  const busy = { ...disk, remove: async (shown: Parameters<ChatStorage["remove"]>[0]) => { if (shown.chat === "item-taken") throw new Error("Busy"); await disk.remove(shown); } };
  const page = await (await device()).start(Promise.resolve(busy), service);
  await page.flush();
  await page.close();
  const next = await (await device()).start(Promise.resolve(disk), service);
  await next.flush();
  expect([next.draft().text, next.waiting(), next.pending(), (await itemsOn(disk)).items]).toEqual(["", [], [], []]);
});

test("a page that is shown again after another window went on with its messages shows, sends and removes none of them", async () => {
  const disk = locked();
  let frozen = false;
  const thawed = gate();
  const freed = gate();
  const holds = new Set<string>();
  const wait = async () => { if (frozen) await thawed.passed; };
  // The locks of the frozen page are free for all others.
  let isFreed = freed.passed;
  const first = await (await device()).start(Promise.resolve({ ...disk, alone: (name, work, ifFree) => { const until = isFreed; return disk.alone!(name, () => { holds.add(name); return Promise.race([work(), until]).finally(() => holds.delete(name)); }, ifFree); }, holder: async (name) => holds.has(name) ? "first" : undefined, write: async (record) => { await wait(); await disk.write(record); } }));
  first.queueUp("one", "two");
  first.write("draft");
  await first.flush();
  const app = await device();
  frozen = true;
  freed.open();
  isFreed = new Promise(() => {});
  first.changeQueued(first.queue()[1]!.id, "two, changed");
  const second = await app.start(Promise.resolve(disk));
  expect([second.draft().text, second.waiting()]).toEqual(["draft", ["one", "two"]]);
  second.removeQueued(second.queue()[0]!.id);
  await second.flush();
  frozen = false;
  thawed.open();
  await first.back();
  await first.flush();
  expect([first.draft().text, first.waiting()]).toEqual(["", ["two, changed"]]);
  const all = (await itemsOn(disk)).items;
  expect([all.map(({ text }) => text).sort(), new Set(all.map(({ window }) => window)).size]).toEqual([["draft", "two", "two, changed"], 2]);
});

test("a page that lost its lock keeps its newer words when its message comes back from a window that closes", async () => {
  const disk = locked();
  const tab = channel();
  const lost = gate();
  let isLost = false;
  const first = await (await device()).start(Promise.resolve({
    ...disk, alone: (name, work, ifFree) => disk.alone!(name, () => isLost ? work() : Promise.race([work(), lost.passed]), ifFree),
  }), undefined, undefined, undefined, tab());
  first.write("old");
  await first.flush();
  isLost = true;
  lost.open();
  await settle();
  const second = await (await device()).start(Promise.resolve(disk), undefined, undefined, undefined, tab());
  expect(second.draft().text).toBe("old");
  await second.flush();
  first.write("newer");
  await second.close();
  await settle();
  await first.flush();
  await first.close();
  const last = await (await device()).start(Promise.resolve(disk));
  expect([last.draft().text.split("\n\n").sort(), last.waiting()]).toEqual([["newer", "old"], []]);
});

test("a page whose messages went to another window does not send one before it has looked", async () => {
  const disk = locked();
  const app = await device();
  const freed = gate();
  const first = await app.start(Promise.resolve({ ...disk, alone: (name, work, ifFree) => disk.alone!(name, () => Promise.race([work(), freed.passed]), ifFree) }));
  first.queueUp("one");
  await first.flush();
  freed.open();
  const second = await (await device()).start(Promise.resolve(disk));
  await second.flush();
  first.sendQueued();
  await settle();
  expect([app.sent, first.waiting(), second.waiting()]).toEqual([[], [], ["one"]]);
});

test("the account is switched away and back: the same words are there once", async () => {
  const disk = locked();
  const lifetime = new AbortController();
  let slow = 0;
  const write = async (record: Parameters<ChatStorage["write"]>[0]) => { await new Promise((resolve) => setTimeout(resolve, slow)); await disk.write(record); };
  const first = await (await device()).start(Promise.resolve({ ...disk, write }), undefined, lifetime);
  first.queueUp("waits");
  first.write("old");
  await first.flush();
  slow = 15;
  first.write("old and new");
  lifetime.abort();
  const next = await (await device()).start(Promise.resolve(disk));
  await settle();
  await next.flush();
  expect([next.draft().text, next.waiting(), (await itemsOn(disk)).items.length]).toEqual(["old and new", ["waits"], 2]);
});

test("a chat that one window deletes takes the unsent words of each window with it once it is gone", async () => {
  const disk = locked();
  const gone = new Set<string>();
  const service = { ...memoryStorage(), gone: async (chats: readonly string[]) => chats.filter((chat) => gone.has(chat)) };
  const [first, second] = [await (await device()).start(Promise.resolve(disk), service), await (await device()).start(Promise.resolve(disk), service)];
  for (const [at, page] of [first, second].entries()) page.queueUp(`waits ${at}`);
  const place = first.queue()[0]!.place;
  await Promise.all([first.flush(), second.flush()]);
  await first.clear([place]);
  // The other one hears that it is away. As long as it can come back, the words stay.
  await second.leave([place]);
  await second.flush();
  expect([first.waiting(), (await itemsOn(disk)).waiting]).toEqual([[], ["waits 1"]]);
  gone.add(place);
  await second.leave([place]);
  await second.flush();
  expect((await itemsOn(disk)).items).toEqual([]);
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
