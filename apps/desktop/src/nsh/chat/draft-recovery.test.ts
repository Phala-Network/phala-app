// Several windows on one device write, send, close and are killed at random, while the device is slow and fails.
// Whatever happened, each text that the person still wants is somewhere, and none that was sent is there again.
import { mount, signal } from "nsh";
import { expect, test } from "nsh/test";
import type { Unsent } from "./engine/drafts";
import { type ChatStorage, inTurns, memoryStorage } from "./engine/storage";
import { decode, encode, encodeMessage } from "./engine/stored";
import { append } from "./engine/tree";
import type { Attachment, ChatState, Conversation, UserMessage } from "./engine/types";
import { createUnsent } from "./unsent";

const wait = (time = 0) => new Promise<void>((resolve) => setTimeout(resolve, time));
const wordsIn = (text: string) => text.split("\n\n").filter(Boolean);
const question = (id: string, text: string, parentId: string | null): UserMessage => ({ role: "user", id, parentId, createdAt: 0, parts: [{ type: "text", text }] });

/** Two windows or more, and a person who remembers what they wrote. Returns what went wrong. */
export async function play(seed: number, { windows = 3, faults = true, steps = 40 } = {}) {
  let state = seed * 7919;
  const below = (limit: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * limit);
  };
  const disk = memoryStorage();
  const alone = inTurns();
  const service = { runs: [] as string[], chats: new Map<string, Map<string, string>>([["chat", new Map([["original", "original"]])]]) };
  const log: string[] = [];
  const now = { failing: false, offline: false };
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
    wanted.add("b");
  }
  const openWindow = async (name: string, typed?: string) => {
    const over = { promise: Promise.resolve(), resolve: () => {} };
    over.promise = new Promise((resolve) => { over.resolve = resolve; });
    const life = { dead: false };
    /** A step of the device: slow, sometimes refused, and never done once the window is dead. */
    const step = <T extends unknown[], R>(work: (...given: T) => Promise<R>) => async (...given: T): Promise<R> => {
      await wait(below(5));
      if (life.dead) return new Promise<R>(() => {});
      if (now.failing && below(3)) throw new Error("The device fails");
      return work(...given);
    };
    const device: ChatStorage = {
      ...disk, heads: step(disk.heads), record: step(disk.record), write: step(disk.write), remove: step(disk.remove),
      readBlob: step(disk.readBlob), writeBlob: step(disk.writeBlob), removeBlob: step(disk.removeBlob),
      alone: (key, work, ifFree) => life.dead ? new Promise(() => {}) : alone(key, () => life.dead ? Promise.resolve() : Promise.race([work(), over.promise]), ifFree),
    };
    const fresh = `new-${name}-${everTyped.size}-${log.length}`;
    const conversation = (id: string, messages: readonly UserMessage[]): Conversation => messages.reduce<Conversation>((all, message) => append(all, message), { id, title: "", createdAt: 0, updatedAt: 0, messages: [], chosen: {} });
    const known = [...service.chats].map(([id, messages]) => conversation(id, [...messages].map(([id, text], index, all) => question(id, text, all[index - 1]?.[0] ?? null))));
    const chats = signal<ChatState>({
      selectedId: below(3) ? "chat" : fresh, conversations: [...known, conversation(fresh, [])],
      channel: { state: "verified" }, history: { state: "ready", unreadable: 0 }, projects: [], reconnecting: [], settings: { instructions: "" },
    });
    const show = (chat: string, id: string, text: string) => chats.update((all) => ({ ...all, conversations: all.conversations.map((one) => one.id === chat && !one.messages.some((message) => message.id === id) ? append(one, question(id, text, one.messages.at(-1)?.id ?? null)) : one) }));
    let page: ReturnType<typeof createUnsent> | undefined;
    const send = ({ id, text }: { id?: string; text: string }, _model: string, chat = chats().selectedId) => {
      if (!id) throw new Error("No id");
      if (chats().conversations.some((one) => one.messages.some((message) => message.id === id))) log.push(`TWICE ${id}`);
      show(chat, id, text);
      // The request leaves later, unless the window is dead by then. The receipt may not reach it any more.
      void wait(below(6)).then(async () => {
        if (life.dead) return;
        service.runs.push(...wordsIn(text));
        service.chats.set(chat, (service.chats.get(chat) ?? new Map()).set(id, text));
        await wait(below(6));
        if (!life.dead) page?.noteStored(id);
      });
      return true;
    };
    const lifetime = new AbortController();
    const messageOf = (chat: string, id: string) => {
      const text = service.chats.get(chat)?.get(id);
      return text === undefined ? undefined : { chat, id, revision: 1, data: encodeMessage(question(id, text, null)) };
    };
    const leave = mount(() => {
      page = createUnsent({
        device: Promise.resolve(device), loaded: Promise.resolve(), signal: lifetime.signal, state: chats, open: () => true, modelFor: () => "m", takes: () => true, onLeft: () => {}, onHeld: () => {},
        storage: { ...memoryStorage(), records: async () => [], record: async (chat, id) => { await wait(below(4)); if (now.offline) throw new Error("No answer"); return messageOf(chat, id); }, gone: async (ids) => ids.filter((id) => !service.chats.has(id)) },
        engine: { state: chats, send, edit: () => false, stop: () => {}, reconnect: () => {} },
      });
      return null;
    });
    if (typed) { everTyped.set(typed, name); live.add(typed); page!.writeDraft((draft) => ({ ...draft, text: typed })); }
    await wait(below(typed ? 30 : 12));
    const kill = async () => {
      life.dead = true;
      over.resolve();
      const kept = new Set((await disk.heads()).flatMap(({ data }) => wordsIn(decode<Unsent>(data).text)));
      for (const word of live) if (everTyped.get(word) === name && !kept.has(word)) unkept.add(word);
      leave();
      lifetime.abort();
    };
    const close = async () => {
      lifetime.abort();
      await Promise.race([page!.flush(), wait(40)]);
      await kill();
    };
    return { name, page: page!, chats, show, kill, close };
  };

  const open = await Promise.all(Array.from({ length: windows }, (_, index) => openWindow(`w${index}`)));
  for (let at = 0; at < steps; at++) {
    const index = below(windows);
    const window = open[index]!;
    const { page } = window;
    const word = `t${at}`;
    const draft = page.draft();
    const queued = page.queue()[below(page.queue().length)];
    const write = () => { everTyped.set(word, window.name); live.add(word); };
    const replaced = (text: string) => { for (const old of wordsIn(text)) live.delete(old); };
    const attachments: Attachment[] = below(4) ? [] : [{ type: "image", id: `p${word}`, name: word, dataUrl: `picture-${word}` }];
    const action = below(20);
    log.push(`${window.name}:${action}${now.failing ? "!" : ""}`);
    if (action < 3) { replaced(draft.text); write(); page.writeDraft((before) => ({ ...before, text: word, attachments })); }
    else if (action === 3 && draft.text) { write(); page.writeDraft((before) => ({ ...before, text: `${before.text}\n\n${word}` })); }
    else if (action === 4) { if (draft.text && page.enqueueDraft("m")) wordsIn(draft.text).forEach((one) => wanted.add(one)); }
    else if (action < 7) { if (draft.text && page.sendDraft("m")) wordsIn(draft.text).forEach((one) => wanted.add(one)); }
    else if (action === 7 && queued) { page.sendQueued(queued.id); wordsIn(queued.text).forEach((one) => wanted.add(one)); }
    else if (action === 8 && queued) {
      // One that is to go as soon as it can goes with its new words.
      if (wordsIn(queued.text).every((one) => wanted.has(one))) wanted.add(word);
      replaced(queued.text);
      write(); page.changeQueued(queued.id, word);
    }
    else if (action === 9 && queued) { if (below(2)) { replaced(queued.text); page.removeQueued(queued.id); } else page.moveQueued(queued.id, below(2) ? 1 : -1); }
    else if (action === 10) { const missing = page.pending().find((message) => message.missing); if (missing) await Promise.race([page.takeBack(missing.id), wait(20)]); }
    else if (action === 11) { await (below(2) ? window.kill() : window.close()); open[index] = await openWindow(`w${index}-${at}`, below(2) ? word : undefined); }
    else if (action === 12 && faults) now.failing = !now.failing;
    else if (action === 13) for (const [chat, messages] of service.chats) for (const [id, text] of messages) window.show(chat, id, text);
    else if (action === 14 && draft.text && page.sendDraft("m")) { wordsIn(draft.text).forEach((one) => wanted.add(one)); await wait(below(10)); await window.kill(); open[index] = await openWindow(`w${index}-${at}`); }
    else if (action === 15) now.offline = !now.offline;
    else if (action > 15) {
      // Two windows do something with the same message in the same moment.
      const shared = page.queue().find(({ id }) => open.some((other) => other !== window && other.page.queue().some((one) => one.id === id)));
      const other = shared && open.find((one) => one !== window && one.page.queue().some(({ id }) => id === shared.id));
      for (const [which, one] of (shared && other ? [window, other] : []).entries()) {
        const mine = one.page.queue().find(({ id }) => id === shared!.id);
        if (!mine) continue;
        const own = `${word}-${which}`;
        const act = below(5);
        log.push(`${one.name}/${act}`);
        if (act < 3) { one.page.sendQueued(mine.id); wordsIn(mine.text).forEach((old) => wanted.add(old)); }
        else if (act === 3) { if (wordsIn(mine.text).every((old) => wanted.has(old))) wanted.add(own); replaced(mine.text); everTyped.set(own, one.name); live.add(own); one.page.changeQueued(mine.id, own); }
        else { replaced(mine.text); one.page.removeQueued(mine.id); }
        await wait(below(3));
      }
    }
    await wait(below(8) * below(3));
  }
  now.failing = false;
  now.offline = false;
  for (const window of open) await window.close();
  // What went out arrives, and then everything is opened once more on a healthy device.
  await wait(15);
  const last = await openWindow("last");
  await wait(150);
  await last.page.flush();
  const shown: string[] = [];
  const shownAs: string[] = [];
  for (const { id } of last.chats().conversations) {
    last.chats.update((all) => ({ ...all, selectedId: id }));
    const isNew = last.page.together(id, last.chats().conversations.at(-1)!.id);
    if (isNew && id !== last.chats().conversations.at(-1)!.id) continue;
    for (const [kind, messages] of [["draft", [last.page.draft()]], ["queue", last.page.queue()], ["pending", last.page.pending()]] as const) for (const { text } of messages) { shown.push(...wordsIn(text)); shownAs.push(`${kind} ${text.replaceAll("\n\n", "+")}`); }
  }
  await last.close();
  const counts = (words: readonly string[]) => new Set(words.filter((word, index) => words.indexOf(word) !== index));
  const problems = {
    lost: [...live].filter((word) => !unkept.has(word) && !shown.includes(word) && !service.runs.includes(word)),
    sentTwice: [...counts(service.runs)], unwanted: service.runs.filter((word) => !wanted.has(word)),
    back: shown.filter((word) => service.runs.includes(word)), shownTwice: [...counts(shown)], oneId: log.filter((entry) => entry.startsWith("TWICE")),
  };
  return Object.values(problems).some((found) => found.length) ? { seed, ...problems, shownAs, log: log.join(" ") } : undefined;
}

async function many(from: number, count: number, options: Parameters<typeof play>[1]) {
  const found: NonNullable<Awaited<ReturnType<typeof play>>>[] = [];
  for (let seed = from; seed < from + count; seed += 50) {
    found.push(...(await Promise.all(Array.from({ length: Math.min(50, from + count - seed) }, (_, index) => play(seed + index, options)))).filter((one) => one !== undefined));
  }
  return found;
}
const counted = (found: Awaited<ReturnType<typeof many>>) => ({ failed: found.length, kinds: Object.fromEntries((["lost", "sentTwice", "unwanted", "back", "shownTwice", "oneId"] as const).map((kind) => [kind, found.filter((one) => one[kind].length).length])), first: found.sort((a, b) => a.log.length - b.log.length).slice(0, 4) });

for (const [name, options] of [["one window", { windows: 1, faults: false }], ["one window on a device that fails", { windows: 1 }], ["three windows", { faults: false }], ["three windows on a device that fails", {}]] as const) {
  test(`random writing, sending and closing loses nothing and sends nothing twice: ${name}`, async () => {
    expect(counted(await many(1, 250, options))).toEqual({ failed: 0, kinds: { lost: 0, sentTwice: 0, unwanted: 0, back: 0, shownTwice: 0, oneId: 0 }, first: [] });
  }, 120_000);
}
