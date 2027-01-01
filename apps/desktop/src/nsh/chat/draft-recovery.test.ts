// Two windows take turns closing. A third stays open with an increasingly stale draft and queue.
import { mount } from "nsh";
import { expect, test } from "nsh/test";
import type { Kept } from "./engine/drafts";
import { type ChatRecord, type ChatStorage, memoryStorage } from "./engine/storage";
import { decode, encode, encodeMessage } from "./engine/stored";
import type { Attachment, ChatState, UserMessage } from "./engine/types";
import { createUnsent } from "./unsent";

const original: UserMessage = { id: "original", role: "user", createdAt: 1, parentId: null, parts: [] };
const state = (): ChatState => ({
  selectedId: "chat", conversations: [{ id: "chat", title: "", createdAt: 1, updatedAt: 1, chosen: {}, messages: [original] }],
  channel: { state: "verifying" }, history: { state: "ready", unreadable: 0 }, projects: [], reconnecting: [], settings: { instructions: "" },
});

type Answer = "yes" | "no" | "offline" | "wrong";
async function open(disk: ChatStorage, requested: Map<string, string>, typed = "") {
  // The computer can take a few seconds to become ready after Send. Closing cancels that wait.
  const waiting: { id: string; text: string }[] = [];
  const send = ({ id, text }: { id?: string; text: string }) => {
    if (!id) throw new Error("A request needs a message id");
    waiting.push({ id, text });
    return true;
  };
  const ready = () => {
    for (const { id, text } of waiting.splice(0)) {
      if ([...requested.values()].includes(text)) throw new Error("Sent twice: " + text);
      requested.set(id, text);
    }
  };
  const lifetime = new AbortController();
  const answers = new Map<string, (result: Answer) => void>();
  const record = async (chat: string, id: string): Promise<ChatRecord | undefined> => {
    if (id === original.id) return { chat, id, revision: 1, data: encodeMessage(original) };
    const result = await new Promise<Answer>((resolve) => answers.set(id, resolve));
    if (result === "offline") throw new Error("No answer");
    if (result === "no") return undefined;
    return { chat, id: result === "yes" ? id : "someone-else", revision: 1, data: "" };
  };
  let page: ReturnType<typeof createUnsent> | undefined;
  const leave = mount(() => {
    page = createUnsent({
      device: Promise.resolve(disk), storage: { ...memoryStorage(), record }, loaded: Promise.resolve(), signal: lifetime.signal,
      engine: { state, send, edit: (_original, change) => send(change), stop: () => {}, reconnect: () => {} },
      state, open: () => true, modelFor: () => "m", takes: () => true, onLeft: () => {}, onHeld: () => {},
    });
    return null;
  });
  if (!page) throw new Error("The window did not open.");
  if (typed) page.writeDraft((draft) => ({ ...draft, text: typed }));
  await page.flush();
  const close = () => {
    waiting.length = 0;
    lifetime.abort();
    leave();
    for (const answer of answers.values()) answer("offline");
  };
  return { page, answers, close, ready, waiting };
}

// Faults at the actual storage boundary, including a write that loses an unrelated field.
const mistakes: Record<string, (value: Kept) => Kept> = {
  "lose a draft": (value) => ({ ...value, text: "" }),
  "forget the queue": (value) => ({ ...value, queue: [] }),
  "duplicate a send": (value) => ({ ...value, sending: [...value.sending, ...value.sending] }),
  "move to another chat": (value) => ({ ...value, sending: value.sending.map((item) => ({ ...item, chat: "other" })) }),
  "lose the edit target": (value) => ({ ...value, sending: value.sending.map(({ edits: _, ...item }) => item) }),
  "lose a picture": (value) => ({ ...value, attachments: [] }),
};

async function run(seed: number, mistake?: (value: Kept) => Kept) {
  let random = seed;
  const below = (limit: number) => {
    random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
    return Math.floor(random / 2 ** 32 * limit);
  };
  const disk = memoryStorage();
  const damaged = below(3) === 0;
  if (damaged) await disk.write({ chat: "chat", id: "chat", revision: 1, data: "unreadable" });
  let prunedEarly = false;
  const device: ChatStorage = {
    ...disk,
    write: (record) => disk.write(mistake ? { ...record, data: encode(mistake(decode<Kept>(record.data))) } : record),
    removeBlob: async (chat, id) => {
      const record = await disk.record(chat, chat);
      if (record) {
        const kept = decode<Kept>(record.data);
        if ([kept, ...kept.queue, ...kept.sending].some((item) => item.attachments.some((part) => part.id === id))) prunedEarly = true;
      }
      await disk.removeBlob(chat, id);
    },
  };
  // One entry for each thing the person wrote, independent of device ids, revisions and timers.
  const expected = new Map<string, string>();
  const pictures = new Map<string, string>();
  const requested = new Map<string, string>();
  const service = new Set<string>();
  let other = await open(device, requested);
  const image = { type: "image" as const, id: "start", name: "start", dataUrl: "picture-start" };
  other.page.writeDraft((draft) => ({ ...draft, text: "start", attachments: [image] }));
  other.page.enqueueDraft("m");
  other.page.writeDraft((draft) => ({ ...draft, text: "before" }));
  await other.page.flush();
  const third = await open(device, requested);
  let front = await open(device, requested, "during");
  if (front.page.draft().text !== "before\n\nduring") return { seed, opening: front.page.draft().text };
  expected.set("before\n\nduring", "draft");
  expected.set("start", "queue");
  pictures.set("start", image.dataUrl);
  for (let step = 0; step < 20; step++) {
    const text = String(step + 1);
    const { page } = front;
    const write = () => {
      const previous = page.draft().text;
      if (previous) expected.delete(previous);
      if (below(2)) pictures.set(text, "picture-" + text);
      const attachments: Attachment[] = pictures.has(text) ? [{ type: "image", id: text, name: text, dataUrl: "picture-" + text }] : [];
      page.writeDraft((draft) => ({ ...draft, text, attachments }));
      expected.set(text, "draft");
    };
    const queued = page.queue()[below(page.queue().length)];
    const action = below(12);
    if (step === 0 || (action === 9 && queued)) {
      const [first] = page.queue();
      if (!first) return { seed, step, error: "lost queue" };
      // A previously saved queue must be marked as sending before it leaves.
      page.sendQueued();
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (!front.waiting.some((item) => item.id === first.id)) return { seed, step, error: "queue stalled" };
      const saved = (await disk.heads()).find(({ data }) => data !== "unreadable");
      if (!saved || !decode<Kept>(saved.data).sending.some((item) => item.id === first.id)) return { seed, step, error: "sent before save" };
      expected.set(first.text, "pending");
    } else if (step === 1) {
      const [old] = third.page.queue();
      if (!old) return { seed, step, error: "no original queue" };
      third.page.changeQueued(old.id, text);
      expected.set(text, "queue");
      pictures.set(text, image.dataUrl);
    } else if (step === 2 || action === 10) {
      const mine = third.page.draft().text;
      // The third window can still have the unmerged value from before opening.
      if (expected.get(mine) === "draft" || expected.get(mine) === "queue") expected.delete(mine);
      const theirs = page.draft().text;
      if (theirs && theirs !== mine) expected.set(theirs, "queue");
      third.page.writeDraft((draft) => ({ ...draft, text }));
      expected.set(text, "draft");
    } else if (action === 11 && queued) {
      page.moveQueued(queued.id, below(2) ? 1 : -1);
    } else if (action === 0 && queued) {
      page.removeQueued(queued.id);
      expected.delete(queued.text);
    } else if (action === 1 && queued) {
      const writer = other.page.queue().some(({ id }) => id === queued.id) ? other.page : page;
      writer.changeQueued(queued.id, text);
      expected.delete(queued.text);
      expected.set(text, "queue");
      pictures.set(text, pictures.get(queued.text) ?? "");
    } else if (action === 2 || action === 3) {
      for (const [word, place] of expected) if (place === "edit") expected.delete(word);
      if (action === 2) {
        await page.edit(original.id, text, "m");
        expected.set(text, "edit");
      } else await page.erase([original.id]);
    } else if (action === 4) {
      other.page.sendTo("chat", text, "m", "chat");
      expected.set(text, "pending");
    } else {
      write();
      if (action === 5) {
        page.enqueueDraft("m");
        expected.set(text, "queue");
      }
      if (action === 6) {
        page.sendDraft("m");
        expected.set(text, "pending");
      }
    }
    if (below(2)) front.ready();
    await page.flush();
    await third.page.flush();
    if (below(2)) other.ready();
    // Some answers never come. Others arrive after another write, or concern the wrong id.
    const waiting = other.page.pending().filter(({ id }) => other.answers.has(id));
    const item = waiting[below(waiting.length)];
    if (item && below(4)) {
      const request = requested.get(item.id);
      const answer = (["no", "offline", "wrong", "yes"] as const)[below(request ? 4 : 3)] ?? "offline";
      other.answers.get(item.id)?.(answer);
      other.answers.delete(item.id);
      // Let the answer reach the old window before closing it. A failed check must still be pending.
      await new Promise((resolve) => setTimeout(resolve, 0));
      if ((answer === "wrong" || answer === "offline") && !other.page.pending().includes(item)) return { seed, step, answer, item };
      if (answer === "yes" && request && expected.has(item.text)) {
        expected.set(item.text, "service");
        service.add(request);
      }
    }
    await other.page.flush();
    other.close();
    other = front;
    front = await open(device, requested);
    if (prunedEarly) return { seed, step, error: "picture removed before commit" };
    if (damaged && (await disk.record("chat", "chat"))?.data !== "unreadable") return { seed, step, error: "overwritten" };
    const actual: string[] = [];
    const add = (where: string, item: { text: string; attachments: readonly Attachment[] }) => {
      const image = item.attachments[0];
      const shown = image?.type === "image" ? image.dataUrl : "";
      actual.push([item.text, where, shown].join("/"));
    };
    if (front.waiting.length) return { seed, step, resent: front.waiting };
    const reopened = front.page;
    if (reopened.draft().text) add("draft", reopened.draft());
    for (const queued of reopened.queue()) add("queue", queued);
    for (const message of reopened.pending()) add(message.edits === original.id ? "edit" : "pending", message);
    for (const word of service) actual.push(word + "/service/");
    const wanted = [...expected].map(([word, place]) => [word, place, place === "service" ? "" : pictures.get(word) ?? ""].join("/"));
    if (actual.sort().join() !== wanted.sort().join()) {
      front.close();
      other.close();
      third.close();
      return { seed, step, actual, wanted };
    }
  }
  front.close();
  other.close();
  third.close();
}

test("three windows, closing at each step: every text is in exactly one place", async () => {
  for (let seed = 1001; seed <= 2000; seed++) {
    const failure = await run(seed);
    if (failure) expect(failure).toBe(undefined);
  }
}, 120_000);

test("the reference catches all six planted mistakes", async () => {
  const missed: string[] = [];
  for (const [name, mistake] of Object.entries(mistakes)) {
    let seed = 1;
    while (seed <= 20 && !await run(seed, mistake)) seed++;
    if (seed > 20) missed.push(name);
  }
  expect(missed).toEqual([]);
});
