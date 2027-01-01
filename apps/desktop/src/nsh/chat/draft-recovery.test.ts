// Several windows on one device write, send, close and are killed at random, while the device is slow and fails.
// After each step no message may be in two windows. Whatever happened, each text that the person still wants is somewhere, and none that was sent is there again.
import { mount, signal, type Signal } from "nsh";
import { expect, test } from "nsh/test";
import type { Unsent } from "./engine/drafts";
import { type ChatStorage, inTurns, memoryStorage, RevisionConflict } from "./engine/storage";
import { decode, encode, encodeMessage } from "./engine/stored";
import { append } from "./engine/tree";
import type { AssistantMessage, Attachment, ChatState, Conversation, UserMessage } from "./engine/types";
import { createUnsent } from "./unsent";

const wait = (time = 0) => new Promise<void>((resolve) => setTimeout(resolve, time));
const wordsIn = (text: string) => text.split("\n\n").filter(Boolean);
const question = (id: string, text: string, parentId: string | null): UserMessage => ({ role: "user", id, parentId, createdAt: 0, parts: [{ type: "text", text }] });

const conversation = (id: string, messages: readonly UserMessage[]): Conversation => messages.reduce<Conversation>((all, message) => append(all, message), { id, title: "", createdAt: 0, updatedAt: 0, messages: [], chosen: {} });

const answerTo = (chat: string, parentId: string | null): AssistantMessage => ({ role: "assistant", id: `reply-${chat}-${parentId}`, parentId, createdAt: 0, model: "m", status: "streaming", parts: [], responses: [], run: { id: `run-${chat}-${parentId}`, cursor: 0, at: 0, state: "open" } });

/** Two windows or more, and a person who remembers what they wrote. Returns what went wrong. */
export async function play(seed: number, { windows = 3, faults = true, steps = 40, freezes = false } = {}) {
  let state = seed * 7919;
  const below = (limit: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * limit);
  };
  const disk = memoryStorage();
  const alone = inTurns();
  const holders = new Map<string, string>();
  const service = { runs: [] as string[], chats: new Map<string, Map<string, string>>([["chat", new Map([["original", "original"]])]]), replying: new Map<string, string | null>() };
  const log: string[] = [];
  const twoOwners: string[] = [];
  /** What was written on in a page that may have lost it to another window by then: the longer draft stays beside the shorter one. */
  const inTwo = new Set<string>();
  /** `refusing`: the device takes no note that a message is on its way, as if it had room for less only. */
  const now = { failing: false, offline: false, refusing: false };
  type Window = Awaited<ReturnType<typeof openWindow>>;
  const open: Window[] = [];
  /** What the windows tell each other. */
  const tabs: { name: string; life: { dead: boolean }; hear: (news: readonly string[]) => void }[] = [];
  /** What the person still wants to have or to send. Anything else was replaced or removed by them. */
  const live = new Set<string>();
  /** What they asked to be sent. */
  const wanted = new Set<string>();
  /** Typed in the moment of a cut, or while nothing could be written: it may be lost. */
  const unkept = new Set<string>();
  const everTyped = new Map<string, string>();

  if (below(2)) {
    // As the version before left it.
    const part = { type: "image", id: "old", name: "old", dataUrl: "" };
    await disk.writeBlob("chat", "old", "picture-old");
    await disk.write({ chat: "chat", id: "chat", revision: 3, data: encode({ text: "a", attachments: [part], sending: [{ id: "s", chat: "chat", text: "b", attachments: [] }], queue: [{ id: "q", model: "m", text: "c", attachments: [] }, { id: "r", model: "m", text: "d", attachments: [part] }] }) });
    for (const word of ["a", "b", "c", "d"]) { live.add(word); everTyped.set(word, "before"); }
    // Queued ones go by themselves at the end of a reply.
    for (const word of ["b", "c", "d"]) wanted.add(word);
  }
  // A tab of the version before, which goes on writing its one record for the page of a new chat.
  const old = { revision: 0, word: "", writes: below(3) === 0 };
  const writeOld = async () => {
    if (!old.writes) return;
    const word = `o${everTyped.size}`;
    everTyped.set(word, "old tab");
    for (;;) {
      old.revision += 1;
      try {
        await disk.write({ chat: "new", id: "new", revision: old.revision, data: encode({ text: word, attachments: [], sending: [], queue: [] }) });
        break;
      } catch (error) {
        if (!(error instanceof RevisionConflict)) throw error;
        old.revision = error.current.revision;
      }
    }
    live.delete(old.word);
    live.add(old.word = word);
  };
  /** All that a window shows, at all its places. */
  const shownIn = ({ name, page, chats }: { name: string; page: ReturnType<typeof createUnsent>; chats: Signal<ChatState> }, synced = true) => {
    // The chats that the service has, if the window is to hear of `all`, and the page of a new one.
    const unseen = [...synced ? service.chats.keys() : []].filter((id) => !chats().conversations.some((one) => one.id === id));
    const empty = `${name}-empty`;
    chats.update((all) => ({ ...all, conversations: [...unseen.map((id) => conversation(id, [question(`${id}-first`, "first", null)])), ...all.conversations.filter(({ id }) => id !== empty), conversation(empty, [])] }));
    const { selectedId, conversations } = chats();
    const all = conversations.flatMap(({ id }) => {
      chats.update((all) => ({ ...all, selectedId: id }));
      const fresh = conversations.at(-1)!.id;
      if (page.together(id, fresh) && id !== fresh) return [];
      return ([["draft", [page.draft()]], ["queue", page.queue()], ["pending", page.pending()]] as const).flatMap(([kind, messages]) => messages.map(({ text }) => ({ kind, text, chat: id === fresh ? "" : id })));
    });
    chats.update((all) => ({ ...all, selectedId }));
    return [...all, ...Object.values(page.returned()).map(({ text }) => ({ kind: "edit", text, chat: "" }))];
  };
  const openWindow = async (name: string, typed?: string) => {
    const over = { promise: Promise.resolve(), resolve: () => {} };
    over.promise = new Promise((resolve) => { over.resolve = resolve; });
    const life = { dead: false, closing: false, frozen: false, sure: !freezes };
    let thaw = Promise.resolve();
    /** A step of the device: slow, sometimes refused, and never done once the window is dead. */
    const step = <T extends unknown[], R>(work: (...given: T) => Promise<R>) => async (...given: T): Promise<R> => {
      await wait(below(5));
      await thaw;
      if (life.dead) return new Promise<R>(() => {});
      if (now.failing && below(3)) throw new Error("The device fails");
      return work(...given);
    };
    const device: ChatStorage = {
      ...disk, heads: step(disk.heads), record: step(disk.record), write: step(async (record) => { if (now.refusing && decode<Unsent>(record.data).state === "sending") throw new Error("No room"); await disk.write(record); }), remove: step(disk.remove),
      readBlob: step(disk.readBlob), writeBlob: step(disk.writeBlob), removeBlob: step(disk.removeBlob),
      // A page that is closed or frozen gets no lock, and hears nothing of it.
      alone: (key, work, how) => new Promise((resolve, reject) => {
        let ran = how === true;
        if (!life.dead) alone(key, () => { if (life.dead || life.frozen) return Promise.resolve(); ran = true; holders.set(key, name); const { promise } = over; return Promise.race([work(), promise]).finally(() => holders.delete(key)); }, how).then(() => { if (ran) resolve(); }, reject);
      }),
      holder: async (key) => holders.get(key),
    };
    const fresh = `new-${name}-${everTyped.size}-${log.length}`;
    const known = [...service.chats].map(([id, messages]) => {
      const chat = conversation(id, [...messages].map(([id, text], index, all) => question(id, text, all[index - 1]?.[0] ?? null)));
      return service.replying.has(id) ? append(chat, answerTo(id, chat.messages.at(-1)?.id ?? null)) : chat;
    });
    const chats = signal<ChatState>({
      selectedId: below(3) ? "chat" : fresh, conversations: [...known, conversation(fresh, [])],
      channel: { state: "verified" }, history: { state: "ready", unreadable: 0 }, projects: [], reconnecting: [], settings: { instructions: "" },
    });
    const show = (chat: string, id: string, text: string) => chats.update((all) => ({ ...all, conversations: all.conversations.map((one) => one.id === chat && !one.messages.some((message) => message.id === id) ? append(one, question(id, text, one.messages.at(-1)?.id ?? null)) : one) }));
    /** A reply is over, whole or stopped. */
    const endReply = (chat: string, status: "done" | "stopped") => chats.update((all) => ({ ...all, conversations: all.conversations.map((one) => one.id !== chat ? one : { ...one, messages: one.messages.map((message) => message.role === "assistant" && message.run.state === "open" ? { ...message, status, run: { ...message.run, state: "over" as const } } : message) }) }));
    let page: ReturnType<typeof createUnsent> | undefined;
    /** What the fields for edits still hold, as the device has not taken it yet. */
    const editing = new Set<string>();
    const edit = (text: string, again = false) => {
      editing.add(text);
      void page!.edit("original", text, "m", again).then(() => editing.delete(text), () => {});
    };
    const send = ({ id, text }: { id?: string; text: string }, _model: string, chat = chats().selectedId) => {
      if (!id) throw new Error("No id");
      if (chats().conversations.some((one) => one.messages.some((message) => message.id === id))) log.push(`TWICE ${id}`);
      show(chat, id, text);
      // Now and then the reply takes long, and the person queues, reloads and stops meanwhile.
      if (below(3) === 0) {
        service.replying.set(chat, id);
        chats.update((all) => ({ ...all, conversations: all.conversations.map((one) => one.id === chat ? append(one, answerTo(chat, id)) : one) }));
        void wait(20 + below(80)).then(() => {
          service.replying.delete(chat);
          const status = below(4) ? "done" : "stopped";
          for (const other of open) if (!other.life.dead) other.endReply(chat, status);
          if (!life.dead) endReply(chat, status);
        });
      }
      // Some never reach the service, and nobody is told.
      const isLost = below(now.refusing ? 2 : 8) === 0;
      // The request leaves later, unless the window is dead by then. The receipt may not reach it any more.
      void wait(below(6)).then(async () => {
        if (life.dead || life.frozen || isLost) return;
        service.runs.push(...wordsIn(text));
        service.chats.set(chat, (service.chats.get(chat) ?? new Map()).set(id, text));
        await wait(below(6));
        if (!life.dead) page?.noteStored(id);
        // The others hear of it, each in its time.
        if (below(2)) for (const other of open) void wait(below(20)).then(() => { if (!other.life.dead && other.life !== life) other.show(chat, id, text); });
      });
      return true;
    };
    const lifetime = new AbortController();
    const messageOf = (chat: string, id: string) => {
      const text = service.chats.get(chat)?.get(id);
      return text === undefined ? undefined : { chat, id, revision: 1, data: encodeMessage(question(id, text, null)) };
    };
    const tab = { name, life, hear: (_news: readonly string[]) => {} };
    tabs.push(tab);
    const leave = mount(() => {
      page = createUnsent({
        device: Promise.resolve(device), loaded: Promise.resolve(), signal: lifetime.signal, state: chats, open: () => true, modelFor: () => "m", takes: () => true, onLeft: () => {}, onHeld: () => {},
        tabs: { tell: (news) => { for (const other of tabs) if (other !== tab && !other.life.dead) void wait(below(3)).then(() => { if (!other.life.dead) other.hear(news); }); }, hear: (notice) => { tab.hear = notice; } },
        storage: { ...memoryStorage(), records: async () => [], record: async (chat, id) => { await wait(below(4)); if (now.offline) throw new Error("No answer"); return messageOf(chat, id); }, gone: async (ids) => ids.filter((id) => !service.chats.has(id)) },
        engine: { state: chats, send, edit: (_original, { id, text }, model, chat) => send({ id, text }, model, chat), stop: () => {}, reconnect: () => {} },
      });
      return null;
    });
    if (typed) { everTyped.set(typed, name); live.add(typed); page!.writeDraft((draft) => ({ ...draft, text: typed })); }
    if (below(2)) void wait(below(8)).then(writeOld);
    await wait(below(typed ? 30 : 12));
    /** What it has, written or not: only that can be lost with it. Anything it had dropped before is a fault. */
    const held = () => {
      const sent = chats().conversations.flatMap(({ id, messages }) => [...messages, ...page!.departing(id)].flatMap(({ parts }) => parts.flatMap((part) => part.type === "text" ? wordsIn(part.text) : [])));
      return new Set([...sent, ...editing, ...shownIn({ name, page: page!, chats }).flatMap(({ text }) => wordsIn(text))]);
    };
    const kill = async (had = held()) => {
      life.dead = true;
      over.resolve();
      const kept = new Set((await disk.heads()).flatMap(({ data }) => wordsIn(decode<Unsent>(data).text)));
      for (const word of live) if (everTyped.get(word) === name && !kept.has(word) && had.has(word)) unkept.add(word);
      leave();
      lifetime.abort();
    };
    const close = async () => {
      if (life.dead) return;
      const had = held();
      life.closing = true;
      lifetime.abort();
      await Promise.race([page!.flush(), wait(40)]);
      await kill(had);
    };
    let melt = () => {};
    /** The page waits for the back button: nothing of it goes on, and its locks are free. */
    const freeze = () => {
      life.frozen = true;
      thaw = new Promise((resolve) => { melt = resolve; });
      over.resolve();
      over.promise = new Promise((resolve) => { over.resolve = resolve; });
    };
    const back = async () => {
      life.frozen = false;
      melt();
      await Promise.race([page!.back(), wait(60)]);
    };
    return { name, life, edited: false, edit, page: page!, chats, show, endReply, kill, close, freeze, back };
  };

  open.push(...await Promise.all(Array.from({ length: windows }, (_, index) => openWindow(`w${index}`))));
  const check = (at: number) => {
    const owners = new Map<string, string>();
    for (const one of open) if (one.life.sure && !one.life.dead) for (const word of new Set(shownIn(one, false).flatMap(({ text }) => wordsIn(text)))) {
      if (owners.has(word) && !inTwo.has(word)) twoOwners.push(`${word} ${owners.get(word)} ${one.name} at ${at}`);
      owners.set(word, one.name);
    }
  };
  for (let at = 0; at < steps; at++) {
    const index = below(windows);
    const window = open[index]!;
    const { page } = window;
    const word = `t${at}`;
    if (window.life.frozen) await window.back();
    const draft = page.draft();
    const queued = page.queue()[below(page.queue().length)];
    const write = () => { everTyped.set(word, window.name); live.add(word); };
    const replaced = (text: string) => { for (const old of wordsIn(text)) live.delete(old); };
    const attachments: Attachment[] = below(4) ? [] : [{ type: "image", id: `p${word}`, name: word, dataUrl: `picture-${word}` }];
    const action = below(28);
    log.push(`${window.name}:${action}${now.failing ? "!" : ""}`);
    if (action < 3) { replaced(draft.text); write(); page.writeDraft((before) => ({ ...before, text: word, attachments })); }
    else if (action === 3 && draft.text) { if (freezes) wordsIn(draft.text).forEach((old) => inTwo.add(old)); write(); page.writeDraft((before) => ({ ...before, text: `${before.text}\n\n${word}` })); }
    else if (action === 4) { if (draft.text && page.enqueueDraft("m")) wordsIn(draft.text).forEach((one) => wanted.add(one)); }
    else if (action < 7) { if (draft.text && page.sendDraft("m")) wordsIn(draft.text).forEach((one) => wanted.add(one)); }
    else if (action === 7 && queued) { page.sendQueued(queued.id); wordsIn(queued.text).forEach((one) => wanted.add(one)); }
    else if (action === 8 && queued) {
      // One that is to go as soon as it can goes with its new words.
      if (wordsIn(queued.text).every((one) => wanted.has(one))) wanted.add(word);
      replaced(queued.text);
      write(); page.changeQueued(queued.id, word);
    }
    // Opened to be edited, and saved as it was.
    else if (action === 25 && queued) page.changeQueued(queued.id, queued.text);
    else if (action === 26 && page.returned().original) { replaced(page.returned().original!.text); page.endEdit("original"); }
    else if (action === 27 && freezes) { window.freeze(); await wait(below(40)); if (below(2)) await window.back(); }
    else if (action === 24) { now.offline = true; await window.kill(); open[index] = await openWindow(`w${index}-${at}`); now.offline = false; }
    else if (action === 9 && queued) { if (below(2)) { replaced(queued.text); page.removeQueued(queued.id); } else page.moveQueued(queued.id, below(2) ? 1 : -1); }
    else if (action === 10) { const missing = page.pending().find((message) => message.missing); if (freezes && missing) wordsIn(`${missing.text}\n\n${draft.text}`).forEach((old) => inTwo.add(old)); if (missing) await Promise.race([page.takeBack(missing.id), wait(20)]); }
    else if (action === 11) { await (below(2) ? window.kill() : window.close()); open[index] = await openWindow(`w${index}-${at}`, below(2) ? word : undefined); }
    else if (action === 12 && faults) now.failing = !now.failing;
    // What is read from the service counts as received.
    else if (action === 13) for (const [chat, messages] of service.chats) for (const [id, text] of messages) window.show(chat, id, text);
    else if (action === 14 && draft.text && page.sendDraft("m")) { wordsIn(draft.text).forEach((one) => wanted.add(one)); await wait(below(10)); await window.kill(); open[index] = await openWindow(`w${index}-${at}`); }
    else if (action === 15) now.offline = !now.offline;
    else if (action === 20 && faults) {
      now.refusing = !now.refusing;
      // A first message that could not be noted, with more written behind it.
      if (now.refusing && !draft.text && below(2)) for (const own of [`${word}-0`, `${word}-1`]) {
        replaced(page.draft().text);
        everTyped.set(own, window.name);
        live.add(own);
        wanted.add(own);
        page.writeDraft((before) => ({ ...before, text: own }));
        if (own.endsWith("0") ? page.sendDraft("m") : page.enqueueDraft("m")) await wait(below(30));
      }
    }
    else if (action === 21) void writeOld();
    else if (action === 22 || action === 23) {
      const back = page.returned().original;
      const edits = (words: string, again = false) => { wanted.add(words); live.add(words); everTyped.set(words, window.name); window.edit(words, again); };
      if (window.chats().selectedId !== "chat") continue;
      // One that came back is sent as it is or in other words, or another one beside it.
      if (back && below(3)) { if (below(3)) { replaced(back.text); edits(word, true); } else window.edit(back.text, true); }
      else if (back || (!window.edited && !page.pending().some((message) => message.edits))) { window.edited = true; edits(word); }
    }
    else if (action > 15 && action < 20) {
      // Two windows close, open or send in the same moment.
      const other = open[below(windows)]!;
      const mine = page.queue()[0];
      const theirs = other.page.queue()[0];
      if (mine) { page.sendQueued(); wordsIn(mine.text).forEach((old) => wanted.add(old)); }
      if (theirs && other !== window && !other.life.frozen) { other.page.sendQueued(theirs.id); wordsIn(theirs.text).forEach((old) => wanted.add(old)); }
    }
    await wait(below(8) * below(3));
    check(at);
  }
  for (const window of open) if (window.life.frozen) await window.back();
  // A write of the page that came back can just be refused. After that no message may be in two windows.
  if (freezes) {
    // Once each has its own lock again it has looked once more.
    await wait(1000);
    for (const { life } of open) life.sure = true;
    check(steps);
  }
  now.failing = false;
  now.offline = false;
  now.refusing = false;
  old.writes = false;
  // The draft of a window that closes is in one of the others, and need not wait for the next start.
  // Only what an old tab wrote may wait for it, if the window that had just taken it closes in that moment.
  let stranded: string[] = [];
  const [leaving, ...others] = open;
  if (leaving && others.length) {
    await wait(30);
    await Promise.all(open.map(({ page }) => page.flush()));
    const drafts = wordsIn(shownIn(leaving).filter(({ kind, chat }) => kind === "draft" && (!chat || service.chats.has(chat))).map(({ text }) => text).join("\n\n"));
    await leaving.close();
    for (let tries = 0; tries < 20; tries++) {
      await wait(20);
      const there = others.flatMap((one) => shownIn(one)).flatMap(({ text }) => wordsIn(text));
      stranded = drafts.filter((word) => live.has(word) && everTyped.get(word) !== "old tab" && !there.includes(word) && !service.runs.includes(word));
      if (!stranded.length) break;
    }
  }
  for (const window of open) await window.close();
  // What went out arrives, and then everything is opened once more on a healthy device.
  await wait(15);
  const last = await openWindow("last");
  const counts = (words: readonly string[]) => new Set(words.filter((word, index) => words.indexOf(word) !== index && !inTwo.has(word)));
  const problemsIn = (shown: readonly string[]) => ({
    lost: [...live].filter((word) => !unkept.has(word) && !shown.includes(word) && !service.runs.includes(word)),
    sentTwice: [...counts(service.runs)], unwanted: service.runs.filter((word) => !wanted.has(word)),
    back: shown.filter((word) => service.runs.includes(word) && !inTwo.has(word)), shownTwice: [...counts(shown)], oneId: log.filter((entry) => entry.startsWith("TWICE")), stranded, twoOwners,
  });
  const isRight = (all: ReturnType<typeof shownIn>) => Object.values(problemsIn(all.flatMap(({ text }) => wordsIn(text)))).every((found) => !found.length);
  let all = shownIn(last);
  // It asks for one message after the other.
  for (let tries = 0; tries < 20 && (tries < 2 || !isRight(all)); tries++) {
    await wait(100);
    all = shownIn(last);
  }
  // Of two edits of one message the other shows once the first is given up.
  while (last.page.returned().original) {
    last.page.endEdit("original");
    all.push(...Object.values(last.page.returned()).map(({ text }) => ({ kind: "edit", text, chat: "" })));
  }
  await last.close();
  const shownAs = all.map(({ kind, text }) => `${kind} ${text.replaceAll("\n\n", "+")}`);
  return isRight(all) ? undefined : { seed, ...problemsIn(all.flatMap(({ text }) => wordsIn(text))), shownAs, log: log.join(" ") };
}

async function many(from: number, count: number, options: Parameters<typeof play>[1]) {
  const found: NonNullable<Awaited<ReturnType<typeof play>>>[] = [];
  for (let seed = from; seed < from + count; seed += 50) {
    found.push(...(await Promise.all(Array.from({ length: Math.min(50, from + count - seed) }, (_, index) => play(seed + index, options)))).filter((one) => one !== undefined));
  }
  return found;
}
const counted = (found: Awaited<ReturnType<typeof many>>) => ({ failed: found.length, kinds: Object.fromEntries((["lost", "sentTwice", "unwanted", "back", "shownTwice", "oneId", "stranded", "twoOwners"] as const).map((kind) => [kind, found.filter((one) => one[kind].length).length])), first: found.sort((a, b) => a.log.length - b.log.length).slice(0, 4) });

for (const [name, options] of [["one window", { windows: 1, faults: false }], ["one window on a device that fails", { windows: 1 }], ["two windows", { windows: 2 }], ["three windows on a healthy device", { faults: false }], ["three windows on a device that fails", {}], ["three windows that are frozen and come back", { faults: false, freezes: true }]] as const) {
  test(`random writing, sending and closing loses nothing and sends nothing twice: ${name}`, async () => {
    expect(counted(await many(1, 250, options))).toEqual({ failed: 0, kinds: { lost: 0, sentTwice: 0, unwanted: 0, back: 0, shownTwice: 0, oneId: 0, stranded: 0, twoOwners: 0 }, first: [] });
  }, 120_000);
}
