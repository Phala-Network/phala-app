// No chat is lost: three devices of one account do what people do, in any order and with everything going
// wrong that can, and whatever happens the service decides and nothing goes that nobody was asked about.
//
// Each seed is one run. A failure names its seed and what was done: `run(seed)` does it again. For more than
// the seeds below set FIRST and COUNT, which takes about a tenth of a second for each.
import { expect, test } from "nsh/test";
import { type Asked, type AskedMessage, createChatEngine } from "../engine/engine";
import { fakeService } from "../engine/fake-service";
import { type ChatStorage, type ManyValues, memoryValues, unshared } from "../engine/storage";
import type { OldChat } from "../engine/import-redpill";
import { decode, decodeMessage, type Head } from "../engine/stored";
import { textOf } from "../engine/tree";
import { ChatError, type Conversation } from "../engine/types";
import { type Bytes, fromBase64, fromUtf8, utf8 } from "./bytes";
import { type RecordCipher, Unanswered } from "./channel";
import { carryNote, vaultChats } from "./chats";
import { type AccountKey, holdKey, newAccountKey } from "./keys";
import { modelService, type Removal, type Stored, wired } from "./model-service";

const FIRST = 1;
const COUNT = 40;
const STEPS = 45;
const DEVICES = 3;
const VAULT = "01941a00-0000-7000-8000-000000000001";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The same numbers for the same seed: mulberry32. */
const dice = (seed: number) => () => {
  seed = seed + 0x6d2b79f5 | 0;
  let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
  t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
  return ((t ^ t >>> 14) >>> 0) / 2 ** 32;
};

/** Hides nothing, but like the real one opens only what was sealed for that very place. */
const sealAt = async (_key: Uint8Array, place: object, content: Uint8Array) => utf8(`${JSON.stringify(place)}\n${fromUtf8(content)}`);
const openAt = async (_key: Uint8Array, place: object, content: Uint8Array): Promise<Bytes> => {
  const [at, ...rest] = fromUtf8(content).split("\n");
  if (at !== JSON.stringify(place)) throw new Error("This was sealed for another place.");
  return utf8(rest.join("\n"));
};
const cipher = { sealRecord: sealAt, openRecord: openAt, sealBlob: sealAt, openBlob: openAt } as RecordCipher;
const contentOf = ({ ciphertext }: Stored) => fromUtf8(fromBase64(ciphertext!)).split("\n").slice(1).join("\n");

/** What a list shows of a chat. */
const look = ({ title, pinned, archived, updatedAt }: Pick<Head, "title" | "pinned" | "archived" | "updatedAt">) => JSON.stringify([title, Boolean(pinned), Boolean(archived), updatedAt]);

async function run(seed: number): Promise<string | undefined> {
  const random = dice(seed);
  const below = (count: number) => Math.floor(random() * count);
  const one = <T>(all: readonly T[]): T | undefined => all[below(all.length)];
  const log: string[] = [];
  const wrong: string[] = [];

  // --- What people said yes to, and what the service did ---
  /** The ways in which a chat looked when somebody said that it is to go for good. */
  const agreed = new Map<string, Set<string>>();
  /** The same for a message, by its text. */
  const agreedMessages = new Map<string, Set<string>>();
  const note = (all: Map<string, Set<string>>, key: string, value: string) => void all.set(key, (all.get(key) ?? new Set()).add(value));
  const erased = new Set<string>();
  /** Messages that a device was told are stored, by their chat. */
  const stored = new Map<string, { chat: string; text: string }>();
  const onRemoval = ({ chat, binned, head, messages }: Removal) => {
    if (messages) {
      for (const record of messages) {
        const message = decodeMessage(contentOf(record));
        if (!agreedMessages.get(record.id)?.has(textOf(message))) wrong.push(`message ${textOf(message)} of ${chat} was erased, and nobody said so`);
        stored.delete(record.id);
        erased.add(textOf(message));
      }
      return;
    }
    // What is left of an import that failed: it was in no list, as nothing described it, and nobody was told that it is stored.
    if (!head && ![...stored.values()].some((message) => message.chat === chat)) return;
    const was = head ? `${binned} ${look(decode<Head>(contentOf(head)))}` : "nothing";
    if (!agreed.get(chat)?.has(was)) wrong.push(`${chat} was deleted as ${was}, and people agreed to ${[...agreed.get(chat) ?? []].join(" or ") || "nothing"}`);
    for (const [id, message] of stored) if (message.chat === chat) stored.delete(id);
  };
  /** All that each chat ever was at the service. */
  const ever = new Map<string, Set<string>>();
  const words = (messages: readonly { id: string; text: string }[]) => messages.map(({ id, text }) => `${id} ${text}`).sort().join("\n");
  const atService = (chat: string) => words([...model.records.values()].filter((record) => record.chat_id === chat && record.id !== chat).map((record) => {
    try {
      return { id: record.id, text: textOf(decodeMessage(contentOf(record))) };
    } catch {
      return { id: record.id, text: "?" };
    }
  }));
  const model = modelService(one([2, 5, Infinity]), { onRemoval, onChange: (chat) => note(ever, chat, atService(chat)) });

  // --- The devices ---
  let key: AccountKey = await holdKey(newAccountKey(), { vault: VAULT, version: 1 });
  const service = (send: Parameters<typeof wired>[0]) => wired(send);
  /** A device that always has a connection. Runs write through it, too. */
  const another = () => vaultChats({ service: service((method, path, body) => model.act(method, path, body)), key, cipher, copy: memoryValues() });
  let other = another();
  const hub = Object.fromEntries(Object.keys(other).map((name) => [name, (...given: never[]) => (other[name as keyof typeof other] as (...given: never[]) => unknown)(...given)])) as unknown as ChatStorage;
  let replies = 0;
  const runs = fakeService({ chats: hub, answer: () => ({ text: `Answer ${++replies}` }) });

  const device = (name: number) => {
    const values = memoryValues();
    const state = { up: true, /** The connection goes after so many more requests. */ left: Infinity, /** So many answers are lost once the service did it. */ lost: 0, /** The app ends after so many more writes. */ writes: Infinity };
    let requests = 0;
    const copy: ManyValues = { ...values, async write(changes) {
      for (const change of changes) {
        if (state.writes-- <= 0) throw new Error("The app has ended.");
        await values.write([change]);
      }
    } };
    const ask = service(async (method, path, body) => {
      requests += 1;
      if (!state.up || state.left-- <= 0) {
        state.up = false;
        throw new Unanswered();
      }
      if (path.includes("&wait=")) await sleep(8);
      if (!state.up) throw new Unanswered();
      const answer = await model.act(method, path, body);
      if (method !== "GET" && state.lost > 0) {
        state.lost -= 1;
        throw new Unanswered();
      }
      return answer;
    });
    const open = async () => {
      const ending = new AbortController();
      const over = () => { if (ending.signal.aborted) throw new Error("The app has ended."); };
      // What an app that ended still had under way reaches nothing.
      const own = unshared({ ...copy, write: async (changes) => { over(); await copy.write(changes); } });
      const storage: ChatStorage = vaultChats({ service: { ask: async (asked) => { over(); return ask.ask(asked); }, send: async (asked) => { over(); return ask.send(asked); }, open: async (asked) => { over(); return ask.open(asked); } }, key, cipher, copy: own });
      const engine = createChatEngine({
        storage, account: VAULT, device: memoryValues(), retryDelay: () => 4, onChange: () => {},
        transport: { ...runs.transport, start: async (...turn) => { if (!state.up) throw new Unanswered(); return runs.transport.start(...turn); }, follow: (...asked) => { if (!state.up) throw new ChatError("network", "None."); return runs.transport.follow(...asked); } },
        onStored: (id) => {
          for (const { id: chat, messages } of engine.state().conversations) for (const message of messages) if (message.id === id) stored.set(id, { chat, text: textOf(message) });
        },
      });
      await Promise.all([engine.load(), engine.verify()]);
      return { engine, end: () => { ending.abort(); engine.dispose(); } };
    };
    return {
      name, values, state, open, app: undefined as unknown as Awaited<ReturnType<typeof open>>,
      asked: () => { const now = requests; requests = 0; return now; },
      /** Questions on the screen that nobody has answered yet. */
      questions: [] as (() => Promise<void> | void)[],
    };
  };
  const devices = Array.from({ length: DEVICES }, (_, at) => device(at));
  for (const one of devices) one.app = await one.open();
  const restart = async (one: typeof devices[number]) => {
    one.app.end();
    one.questions = [];
    one.state.writes = Infinity;
    one.app = await one.open();
  };
  const settled = () => sleep(12);

  // --- What people do ---
  const oldMessage = (chat: OldChat, text: string): OldChat["messages"][number] => ({
    role: "user", id: `${chat.id}-${chat.messages.length}`, parentId: chat.messages.at(-1)?.id ?? null, createdAt: chat.messages.length + 1,
    parts: [{ type: "text", text }], origin: { id: `${chat.id}-${chat.messages.length}`, hash: text },
  });
  const oldChats = ["a", "b"].map((id): OldChat => ({ id, title: `Old ${id}`, createdAt: 1, updatedAt: 1, chosen: {}, messages: [], imported: { from: "RedPill", id, at: 1 } }));
  for (const chat of oldChats) chat.messages.push(oldMessage(chat, `First of ${chat.id}`));
  const backups: (() => void)[] = [];
  let count = 0;
  const say = (kind: string) => `${kind} ${++count}`;
  const listed = (one: typeof devices[number], binned = false) => one.app.engine.state().conversations.filter((chat) => !chat.temporary && (chat.body || chat.messages.length) && Boolean(chat.binnedUntil) === binned);
  /** Opens a chat, and tells it as it shows then. */
  const opened = async (one: typeof devices[number], chat: Conversation | undefined): Promise<Conversation | undefined> => {
    if (!chat) return undefined;
    one.app.engine.select(chat.id);
    await settled();
    return one.app.engine.state().conversations.find(({ id }) => id === chat.id);
  };
  /** A chat as it showed, and if there was something in that which only this person did and the service does not have, how it was `before` that. */
  interface Seen { shown: Conversation; before?: Head; moves?: boolean }
  const seenBy = async (on: typeof devices[number]): Promise<Seen[]> => Promise.all(on.app.engine.state().conversations.map(async (shown) => {
    try {
      const before = decode<Head>(contentOf({ ciphertext: (await on.values.getItem(`record/${shown.id}/${shown.id}`))!.split(" ")[1]! } as Stored));
      return { shown, moves: Boolean(JSON.parse((await on.values.getItem(`chat/${shown.id}`))!).binned_until) !== Boolean(shown.binnedUntil), before: on.app.engine.waits() || before.updatedAt < shown.updatedAt ? before : undefined };
    } catch {
      return { shown };
    }
  }));
  /** What a question is about, and the chats as they showed at that moment. */
  const question = async (on: typeof devices[number], ask: () => Promise<Asked>): Promise<[Asked, Seen[]]> => {
    for (;;) {
      const [before, asked, after] = [await seenBy(on), await ask(), await seenBy(on)];
      if (JSON.stringify(before) === JSON.stringify(after)) return [asked, after];
    }
  };
  /** Somebody saw these in a question, and says yes to it. */
  const agree = (seen: readonly Seen[], { chats }: Asked) => {
    for (const { chat } of chats) for (const { shown, before, moves } of seen) {
      if (shown.id !== chat) continue;
      note(agreed, chat, `${Boolean(shown.binnedUntil)} ${look(shown)}`);
      if (before) note(agreed, chat, `${Boolean(shown.binnedUntil)} ${look(before)}`);
      // On its way into the bin, or back: the service may not have that yet.
      if (moves) note(agreed, chat, `${!shown.binnedUntil} ${look(before ?? shown)}`);
    }
  };
  const actions: Record<string, [weight: number, (on: typeof devices[number]) => Promise<unknown> | unknown]> = {
    "writes a new chat": [6, async ({ app: { engine } }) => { engine.create(); engine.send({ text: say("New") }, "m"); }],
    "writes on": [7, async (on) => { const chat = await opened(on, one(listed(on))); if (chat) on.app.engine.send({ text: say("More") }, "m"); }],
    "edits": [2, async (on) => {
      const chat = await opened(on, one(listed(on)));
      const message = one(chat?.messages.filter(({ role, erased }) => role === "user" && !erased) ?? []);
      if (message) on.app.engine.edit(message.id, { text: say("Edited") }, "m");
    }],
    // Not while a question is open, which covers the list.
    "renames": [3, (on) => { const chat = one(listed(on)); if (chat && !on.questions.length) on.app.engine.rename(chat.id, say("Name")); }],
    "pins": [2, (on) => { const chat = one(listed(on)); if (chat && !on.questions.length) on.app.engine.pin(chat.id, !chat.pinned); }],
    "bins": [4, (on) => { const chat = one(listed(on)); if (chat) void on.app.engine.bin(chat.id); }],
    "restores": [3, (on) => { const chat = one(listed(on, true)); if (chat) void on.app.engine.restore(chat.id); }],
    "asks whether a chat goes": [4, async (on) => {
      const chat = one(listed(on, random() < 0.7));
      if (!chat) return;
      const { engine } = on.app;
      const [asked, seen] = await question(on, () => engine.asked([chat.id]));
      on.questions.push(() => { agree(seen, asked); engine.remove(chat.id, asked); });
    }],
    "asks whether the bin is emptied": [3, async (on) => {
      const { engine } = on.app;
      if (!await engine.refreshList()) return;
      const [asked, seen] = await question(on, () => engine.asked("bin"));
      on.questions.push(async () => { agree(seen, asked); await engine.emptyBin(asked); });
    }],
    "asks whether all chats go": [0.3, async (on) => {
      const { engine } = on.app;
      if (!await engine.refreshList()) return;
      const [asked, seen] = await question(on, () => engine.asked("all"));
      on.questions.push(async () => { agree(seen, asked); await engine.removeAll(asked); });
    }],
    "asks whether a message goes": [6, async (on) => {
      const chat = await opened(on, one(listed(on)));
      const message = one(chat?.messages.filter(({ erased }) => !erased) ?? []);
      if (!message) return;
      const following = random() < 0.5;
      const { engine } = on.app;
      const asked: AskedMessage = engine.askedMessage(message.id);
      const seen = chat!.messages.filter(({ id }) => following ? asked.messages.has(id) : id === message.id);
      on.questions.push(async () => {
        for (const message of seen) note(agreedMessages, message.id, textOf(message));
        await engine.erase(asked, following).catch(() => {});
      });
    }],
    "says yes": [12, (on) => on.questions.shift()?.()],
    "imports a chat": [1.5, async (on) => {
      const [id, message, text] = [crypto.randomUUID(), crypto.randomUUID(), say("Imported")];
      const chat: Conversation = { id, title: text, createdAt: 1, updatedAt: 1, chosen: {}, messages: [{ role: "user", id: message, parentId: null, createdAt: 1, parts: [{ type: "text", text }] }] };
      const { imported } = await on.app.engine.importChats([chat], [], new AbortController().signal, () => {});
      if (imported) stored.set(message, { chat: id, text });
    }],
    // The old app goes on with them meanwhile, and every device may take them over.
    "takes over the old chats": [2, async (on) => {
      const grown = one(oldChats);
      if (random() < 0.5) grown?.messages.push(oldMessage(grown, say("Old")));
      const { engine } = on.app;
      const moved = await engine.moveChats(oldChats, async (id) => structuredClone(oldChats.find((old) => old.id === id)!), [], new AbortController().signal, () => {}).catch((error) => {
        if (!(error instanceof ChatError)) throw error;
        return undefined;
      });
      if (!moved?.whole || moved.leftOut.length) return;
      const texts = new Set([...model.records.values()].flatMap((record) => {
        try {
          return record.id === record.chat_id ? [] : textOf(decodeMessage(contentOf(record)));
        } catch {
          return [];
        }
      }));
      for (const text of oldChats.flatMap(({ messages }) => messages.map(textOf))) if (!texts.has(text) && !erased.has(text)) wrong.push(`device ${on.name} said that the old chats are here, and ${text} is not`);
    }],
    "exports": [5, (on) => exported(on)],
    "opens the app again": [3, restart],
    "changes the key": [0.7, async (on) => {
      if (!on.state.up) return;
      const next = await holdKey(newAccountKey(), { vault: VAULT, version: key.version + 1 });
      const there = () => [...model.rows.values()].flatMap(({ id, deleted }) => deleted ? [] : id);
      const wraps = await another().wrapFor(next);
      const before = key;
      // As the service, which wants one for every chat there is.
      if (there().some((chat) => !wraps[chat])) return;
      model.rotate(next.version, wraps);
      key = next;
      // A state from before would need the key before.
      backups.length = 0;
      other = another();
      for (const one of devices) {
        one.app.end();
        await carryNote(unshared(one.values), before, next);
        await restart(one);
      }
    }],
    // --- What goes wrong ---
    "has no connection": [5, ({ state }) => { state.up = false; }],
    "has a connection again": [8, ({ state, app }) => { state.up = true; state.left = Infinity; app.engine.reconnect(); }],
    "loses the connection soon": [3, ({ state }) => { if (state.up) state.left = below(5); }],
    "gets no answer to what is done": [3, ({ state }) => { state.lost = 1 + below(2); }],
    "loses a file": [4, async ({ values }) => { const at = one((await values.keys()).filter((key) => !key.startsWith("waiting/") && !key.startsWith("noted/"))); if (at) await values.removeItem(at); }],
    "has a damaged file": [3, async ({ values }) => { const at = one(await values.keysOf("record/")); if (at) await values.setItem(at, one(["1 ?", "x", "", "99 AAAA"])!); }],
    "ends in the middle of writing": [3, async (on) => { on.state.writes = below(6); await settled(); await restart(on); }],
    "has a newer app, which writes": [0.5, async () => {
      const message = one([...model.records.values()].filter((record) => record.id !== record.chat_id && record.ciphertext && !model.rows.get(record.chat_id)?.deleted));
      if (!message) return;
      const place = { vault: VAULT, chat: message.chat_id, record: message.id, revision: message.revision! + 1 };
      await hub.write({ chat: message.chat_id, id: message.id, revision: message.revision! + 1, data: JSON.stringify({ version: 99, value: { place } }) }).catch(() => {});
      stored.delete(message.id);
    }],
    "finds no room at the service": [1, () => { model.fill(true); }],
    "finds room again": [3, () => { model.fill(false); }],
    "keeps a backup": [2, () => { backups.push(model.backup()); }],
    "is restored from a backup": [0.7, () => {
      const back = one(backups);
      if (!back) return;
      back();
      // What came after it is not at the service any more. Nobody was promised that.
      for (const [id] of stored) if (!model.records.get(id)?.ciphertext) stored.delete(id);
    }],
  };
  /** A copy of everything says what is missing, or nothing is. */
  const exported = async (on: typeof devices[number]) => {
    const { engine } = on.app;
    // What comes while it is read may be in it or not.
    const there = new Set([...model.rows.values()].filter((row) => !row.deleted && !row.binned_until && model.records.has(row.id)).map(({ id }) => id));
    // So is one that was deleted there, which is under way or is just being refused.
    for (const key of await on.values.keysOf("waiting/")) there.delete(key.slice("waiting/".length));
    const { chats, partial, unread, unknown, heard } = await engine.readWhole();
    const own = (chat: Conversation) => words(chat.messages.map((message) => ({ id: message.id, text: textOf(message) })));
    for (const chat of chats) {
      if (partial.has(chat.id) || engine.state().history.unsaved || chat.messages.some((message) => message.role === "assistant" && (message.status !== "done" || message.run.state !== "over"))) continue;
      if (!ever.get(chat.id)?.has(own(chat))) wrong.push(`device ${on.name} exported ${chat.title} as whole with ${own(chat) || "nothing"}, which it never was`);
    }
    if (!heard || partial.size || unread.length || unknown || !on.state.up) return;
    const got = new Set(chats.map(({ id }) => id));
    for (const row of model.rows.values()) if (there.has(row.id) && !row.deleted && !row.binned_until && !got.has(row.id) && !engine.state().conversations.some(({ id, binnedUntil }) => id === row.id && binnedUntil)) wrong.push(`device ${on.name} exported all without ${row.id}, and did not say so`);
  };

  const all = Object.entries(actions);
  const weights = all.reduce((sum, [, [weight]]) => sum + weight, 0);
  for (let step = 0; step < STEPS && !wrong.length; step++) {
    let at = random() * weights;
    const [name, [, act]] = all.find(([, [weight]]) => (at -= weight) < 0) ?? all[0]!;
    const on = one(devices)!;
    log.push(`${on.name} ${name}`);
    try {
      await act(on);
    } catch (error) {
      wrong.push(`${name} failed: ${error} ${error instanceof AggregateError ? error.errors : ""}`);
    }
    if (random() < 0.7) await settled();
    const asked = on.asked();
    if (asked > 400) wrong.push(`device ${on.name} asked ${asked} times in one step`);
  }

  // --- At the end everything is well again, and all devices have what the service has ---
  model.fill(false);
  for (const on of devices) {
    Object.assign(on.state, { up: true, left: Infinity, lost: 0 });
    await restart(on);
  }
  const live = () => [...model.rows.values()].filter((row) => !row.deleted && row.id !== VAULT && model.records.get(row.id)?.ciphertext);
  // A new name waits while the chat is in the bin, which takes nothing.
  const theirs = () => live().map((row) => `${row.id} ${row.binned_until ? "in the bin" : decode<Head>(contentOf(model.records.get(row.id)!)).title}`).sort().join("\n");
  const mine = (on: typeof devices[number]) => on.app.engine.state().conversations.filter((chat) => chat.body || chat.messages.length).map((chat) => `${chat.id} ${chat.binnedUntil ? "in the bin" : chat.title}`).sort().join("\n");
  for (let tries = 0; tries < 60 && !wrong.length && devices.some((on) => mine(on) !== theirs() || on.app.engine.waits()); tries++) await sleep(10);
  for (const on of devices) {
    if (wrong.length) break;
    if (mine(on) !== theirs()) wrong.push(`device ${on.name} has in the end (${JSON.stringify(on.app.engine.state().history)}, list read to ${await on.values.getItem("cursor/")} with ${await on.values.getItem("sum/")})\n${mine(on)}\nof ${(await on.values.keys()).join(" ")}\nand the service\n${theirs()}`);
    // One that changes meanwhile is read once more.
    for (let tries = 0; tries < 20 && (!tries || on.app.engine.state().conversations.some(({ body, behind }) => body === "absent" || behind === true)); tries++) {
      await on.app.engine.readAll(live().map(({ id }) => id));
      await sleep(10);
    }
    for (const { id } of live()) {
      const chat = on.app.engine.state().conversations.find((one) => one.id === id);
      const now = chat && words(chat.messages.map((message) => ({ id: message.id, text: textOf(message) })));
      const should = atService(id);
      // Of what cannot be read the chat says that it cannot.
      if (chat && now !== should && !(should.includes(" ?") && (chat.behind || chat.body))) wrong.push(`device ${on.name} has ${id} in the end as\n${now} (${chat.body ?? chat.behind ?? "whole"})\nand the service as\n${should}`);
    }
  }
  for (const [id, { chat, text }] of stored) if (!model.records.get(id)?.ciphertext) wrong.push(`${text} of ${chat} was stored, and is gone`);
  for (const on of devices) on.app.end();
  return wrong.length ? `Seed ${seed}: ${wrong.join("; ")}\n${log.join("\n")}` : undefined;
}

test("whatever people do on three devices, and whatever goes wrong, nothing goes that nobody was asked about, and what is missing is said", async () => {
  const failed: string[] = [];
  const seeds = Array.from({ length: COUNT }, (_, at) => FIRST + at);
  const lane = async () => { for (let seed; (seed = seeds.shift()) !== undefined;) { const wrong = await run(seed); if (wrong) failed.push(wrong); } };
  await Promise.all(Array.from({ length: 8 }, lane));
  expect(failed.length ? failed.sort((a, b) => a.length - b.length)[0] : "").toBe("");
}, 120_000);
