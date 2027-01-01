// No chat is lost: three devices of one account do what people do, in any order and with everything going
// wrong that can, and whatever happens the service decides and nothing goes that nobody was asked about.
//
// Each seed is one run. A failure names its seed and what was done: `run(seed)` does it again. For more than
// the seeds below set FIRST and COUNT, which takes about a tenth of a second for each.
import { expect, test } from "nsh/test";
import { type Asked, createChatEngine } from "../engine/engine";
import { fakeService } from "../engine/fake-service";
import { type ChatStorage, type ManyValues, memoryValues, type Shown, unshared } from "../engine/storage";
import type { RemovedEntry } from "../engine/records";
import { decode, decodeMessage, type Head } from "../engine/stored";
import { textOf } from "../engine/tree";
import { offered } from "../engine/trial";
import { ChatError, type Conversation } from "../engine/types";
import { type Bytes, fromBase64, fromUtf8, utf8 } from "./bytes";
import { type RecordCipher, Unanswered } from "./channel";
import { carryNote, vaultChats } from "./chats";
import { type AccountKey, holdKey, newAccountKey } from "./keys";
import { modelService, type Removal, type Stored, wired } from "./model-service";

// What is not offered now is to hold all the same, for when it is.
for (const way of Object.keys(offered) as (keyof typeof offered)[]) offered[way] = way !== "autoDelete";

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

/** Mistakes that are made on purpose, to see that they are found. */
type Mistake = "deletes whatever is there" | "erases whatever is there" | "exports nothing without a connection"
  | "a new key leaves out what was deleted" | "a message comes back without its pictures" | "a reply that was erased is not kept";

async function run(seed: number, mistake?: Mistake): Promise<string | undefined> {
  const random = dice(seed);
  const below = (count: number) => Math.floor(random() * count);
  const one = <T>(all: readonly T[]): T | undefined => all[below(all.length)];
  const log: string[] = [];
  const wrong: string[] = [];

  // --- What people said yes to, and what the service did ---
  /** What each state of a chat was, who made it, and from which one. */
  const states = new Map<string, { content: string; look: string; who?: string; before?: number }>();
  const stateAt = (chat: string, state: number) => `${chat} ${state}`;
  /** The states of chats that somebody saw when they said that it is to go, or something of it. Each counts once. */
  const agreed: { chat: string; state?: number; who: string; message?: string }[] = [];
  /** Messages that a device was told are stored, by their chat. */
  const stored = new Map<string, { chat: string; text: string; picture?: string }>();
  const onRemoval = ({ chat, head, messages }: Removal, who?: string) => {
    // What is left of an import that failed: it was in no list, as nothing described it, and nobody was told that it is stored.
    if (!messages && !head && ![...stored.values()].some((message) => message.chat === chat)) return;
    const at = agreed.findIndex((one) => {
      if (one.chat !== chat || one.who !== who || Boolean(one.message) !== Boolean(messages)) return false;
      if (messages && !messages.some(({ id }) => id === one.message)) return false;
      // Nothing but what the same device did may have come since. Without a state nobody was asked about anything.
      let now = states.get(stateAt(chat, model.rows.get(chat)!.seq));
      for (let state = model.rows.get(chat)!.seq; state !== one.state;) {
        if (now?.who !== who || now?.before === undefined) return false;
        state = now.before;
        now = states.get(stateAt(chat, state));
      }
      return true;
    });
    if (at < 0) wrong.push(`device ${who} ${messages ? "erased messages of" : "deleted"} ${chat} as ${model.rows.get(chat)!.seq}, and people agreed to ${JSON.stringify(agreed.filter((one) => one.chat === chat))}`);
    else agreed.splice(at, 1);
  };
  /** All that each chat ever was at the service. */
  const ever = new Map<string, Set<string>>();
  /** The text of a reply that is whole. */
  const replyIn = (record: Stored) => {
    try {
      const message = decodeMessage(contentOf(record));
      return message.role === "assistant" && !message.erased && message.status === "done" && message.run.state === "over" ? textOf(message) : undefined;
    } catch {
      return undefined;
    }
  };
  const words = (messages: readonly { id: string; text: string }[]) => messages.map(({ id, text }) => `${id} ${text}`).sort().join("\n");
  const atService = (chat: string) => words([...model.records.values()].filter((record) => record.chat_id === chat && record.id !== chat).map((record) => {
    try {
      return { id: record.id, text: textOf(decodeMessage(contentOf(record))) };
    } catch {
      return { id: record.id, text: "?" };
    }
  }));
  const note = (all: Map<string, Set<string>>, key: string, value: string) => void all.set(key, (all.get(key) ?? new Set()).add(value));
  /** What a list shows of it. */
  const look = ({ title, pinned, archived }: Pick<Head, "title" | "pinned" | "archived">, binned: boolean) => JSON.stringify([title, Boolean(pinned), Boolean(archived), binned]);
  const lookAt = (chat: string) => {
    try {
      return look(decode<Head>(contentOf(model.records.get(chat)!)), Boolean(model.rows.get(chat)!.binned_until));
    } catch {
      return "";
    }
  };
  const last = new Map<string, number>();
  const model = modelService(one([2, 5, Infinity]), { onRemoval, onChange: (chat, who) => {
    note(ever, chat, atService(chat));
    const { seq } = model.rows.get(chat)!;
    // Asked for once more, and nothing changed.
    if (last.get(chat) === seq && states.has(stateAt(chat, seq))) return;
    states.set(stateAt(chat, seq), { content: atService(chat), look: lookAt(chat), who, before: last.get(chat) });
    last.set(chat, seq);
  } });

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
      if (mistake === "deletes whatever is there" && method === "DELETE" && path.includes("?state=")) path = `${path.split("?")[0]}?state=${model.rows.get(path.split("/")[3]!.split("?")[0]!)?.seq ?? 0}`;
      if (mistake === "erases whatever is there" && path.endsWith("/erase")) body = utf8(JSON.stringify({ ...JSON.parse(fromUtf8(body as Bytes)), state: model.rows.get(path.split("/")[3]!)!.seq }));
      if (mistake === "a message comes back without its pictures" && path === "/v1/removed" && method === "POST" && fromUtf8(body as Bytes).includes("blobs")) return [200, {}];
      const answer = await model.act(method, path, body, String(name));
      if (mistake === "a reply that was erased is not kept") {
        const hidden = model.hidden();
        for (let at = hidden.length; at--;) if (!hidden[at]!.row && hidden[at]!.records.some((record) => replyIn(record))) hidden.splice(at, 1);
      }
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
          for (const { id: chat, messages } of engine.state().conversations) for (const message of messages) if (message.id === id) stored.set(id, { chat, text: textOf(message), picture: message.parts.flatMap((part) => part.type === "image" ? part.id : [])[0] });
        },
      });
      await Promise.all([engine.load(), engine.verify()]);
      return { engine, end: () => { ending.abort(); engine.dispose(); } };
    };
    return {
      name, values, state, open,
      /** A chat is on its way into the bin or back. */
      moving: false,
      /** So many own changes that are not saved yet. */
      changing: 0,
      app: undefined as unknown as Awaited<ReturnType<typeof open>>,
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
    one.moving = false;
    one.changing = 0;
    one.state.writes = Infinity;
    one.app = await one.open();
  };
  const settled = () => sleep(12);

  // --- What people do ---
  const backups: (() => void)[] = [];
  let count = 0;
  const say = (kind: string) => `${kind} ${++count}`;
  const pictures = () => random() < 0.5 ? [{ type: "image" as const, id: crypto.randomUUID(), name: "a.png", dataUrl: `data:image/png;base64,${btoa(String(count))}` }] : [];
  const listed = (one: typeof devices[number], binned = false) => one.app.engine.state().conversations.filter((chat) => !chat.temporary && (chat.body || chat.messages.length) && Boolean(chat.binnedUntil) === binned);
  /** Opens a chat, and tells it as it shows then. */
  const opened = async (one: typeof devices[number], chat: Conversation | undefined): Promise<Conversation | undefined> => {
    if (!chat) return undefined;
    one.app.engine.select(chat.id);
    await settled();
    return one.app.engine.state().conversations.find(({ id }) => id === chat.id);
  };
  const isBusy = (chat: Conversation) => chat.messages.some((message) => message.role === "assistant" && (message.status !== "done" || message.run.state !== "over"));
  const wordsIn = (chat: Conversation) => words(chat.messages.map((message) => ({ id: message.id, text: textOf(message) })));
  /** What the question is about is what shows at that moment, but for what this device changed and could not store yet. */
  const agreeTo = async (on: typeof devices[number], { chat: id, state }: Shown, message?: string) => {
    const { engine } = on.app;
    // As at this very moment.
    const chat = engine.state().conversations.find((one) => one.id === id);
    // What somebody changes here shows a moment before the app has noted it.
    const unsure = engine.waits() || engine.state().history.unsaved || on.changing > 0;
    const was = state === undefined ? undefined : states.get(stateAt(id, state));
    // It may show something newer: then the state is one before, and nothing goes. Never something older.
    const since = [...states].filter(([at]) => at.startsWith(`${id} `) && Number(at.split(" ")[1]) >= state!).map(([, one]) => one);
    const moves = on.moving || (await on.values.getItem(`waiting/${id}`)) !== null;
    if (chat && was && !chat.behind && !chat.body && !isBusy(chat) && !unsure && !since.some(({ content }) => content === wordsIn(chat))) {
      wrong.push(`device ${on.name} asked about the state ${state} of ${id} with\n${was.content}\nand showed\n${wordsIn(chat)}`);
    }
    if (chat && was?.look && !unsure && !moves && !since.some((one) => one.look === look(chat, Boolean(chat.binnedUntil)))) {
      wrong.push(`device ${on.name} asked about the state ${state} of ${id}, which was ${was.look}, and showed ${look(chat, Boolean(chat.binnedUntil))}`);
    }
    return () => void agreed.push({ chat: id, state, who: String(on.name), message });
  };
  /** Somebody is asked about these, and says yes later. */
  const ask = async (on: typeof devices[number], { chats }: Asked, then: () => Promise<unknown> | void) => {
    const yes = await Promise.all(chats.map((one) => agreeTo(on, one)));
    on.questions.push(async () => { for (const one of yes) one(); await then(); });
  };
  /** Does something that changes what the list shows of a chat. */
  const changes = (on: typeof devices[number], act: () => unknown) => {
    const { app } = on;
    on.changing += 1;
    act();
    void app.engine.saved().finally(() => { if (on.app === app) on.changing -= 1; });
  };
  const actions: Record<string, [weight: number, (on: typeof devices[number]) => Promise<unknown> | unknown]> = {
    "writes a new chat": [6, async ({ app: { engine } }) => { engine.create(); engine.send({ text: say("New"), attachments: pictures() }, "m"); }],
    "writes on": [7, async (on) => { const chat = await opened(on, one(listed(on))); if (chat) on.app.engine.send({ text: say("More"), attachments: pictures() }, "m"); }],
    "edits": [2, async (on) => {
      const chat = await opened(on, one(listed(on)));
      const message = one(chat?.messages.filter(({ role, erased }) => role === "user" && !erased) ?? []);
      if (message) on.app.engine.edit(message.id, { text: say("Edited") }, "m");
    }],
    // Not while a question is open, which covers the list.
    "renames": [3, (on) => { const chat = one(listed(on)); if (chat && !on.questions.length) changes(on, () => on.app.engine.rename(chat.id, say("Name"))); }],
    "pins": [2, (on) => { const chat = one(listed(on)); if (chat && !on.questions.length) changes(on, () => on.app.engine.pin(chat.id, !chat.pinned)); }],
    "bins": [4, (on) => { const chat = one(listed(on)); if (chat && !on.questions.length) { on.moving = true; void on.app.engine.bin(chat.id).finally(() => { on.moving = false; }); } }],
    "restores": [3, (on) => { const chat = one(listed(on, true)); if (chat && !on.questions.length) { on.moving = true; void on.app.engine.restore(chat.id).finally(() => { on.moving = false; }); } }],
    "brings something back": [5, async (on) => {
      const { engine } = on.app;
      const list = await engine.removed().catch(() => undefined);
      const entry = one(list?.entries ?? []);
      if (!entry) return;
      const isDone = await engine.bringBack(entry).then(() => true, () => false);
      const text = entry.message ? [model.records.get(entry.message.id)].map((record) => { try { return record?.ciphertext && textOf(decodeMessage(contentOf(record))); } catch { return undefined; } })[0] : undefined;
      if (isDone && (entry.message ? text !== entry.message.text : !model.records.has(entry.chat))) wrong.push(`device ${on.name} said that ${entry.message?.text ?? entry.title} is back, and it is not`);
    }],
    "asks whether a chat goes": [9, async (on) => {
      const chat = one(listed(on, random() < 0.7));
      if (!chat) return;
      const { engine } = on.app;
      const asked = await engine.asked([chat.id]);
      await ask(on, asked, () => engine.remove(chat.id, asked));
    }],
    "asks whether the bin is emptied": [3, async (on) => {
      const { engine } = on.app;
      if (!await engine.refreshList()) return;
      const asked = await engine.asked("bin");
      await ask(on, asked, () => engine.emptyBin(asked));
    }],
    "asks whether all chats go": [0.3, async (on) => {
      const { engine } = on.app;
      if (!await engine.refreshList()) return;
      const asked = await engine.asked("all");
      await ask(on, asked, () => engine.removeAll(asked));
    }],
    "asks whether a message goes": [6, async (on) => {
      const chat = await opened(on, one(listed(on)));
      const message = one(chat?.messages.filter(({ erased }) => !erased) ?? []);
      if (!message) return;
      const following = random() < 0.5;
      const { engine } = on.app;
      const asked = engine.askedMessage(message.id);
      const yes = await agreeTo(on, asked, message.id);
      on.questions.push(async () => {
        yes();
        await engine.erase(asked, following).catch(() => {});
        changes(on, () => {});
      });
    }],
    // As it shows right now, whatever is on its way.
    "asks at once whether a message goes": [6, async (on) => {
      const { engine } = on.app;
      const chat = engine.state().conversations.find(({ id }) => id === engine.state().selectedId);
      const message = one(chat?.messages.filter(({ erased }) => !erased) ?? []);
      if (!chat || !message || chat.binnedUntil) return;
      const asked = engine.askedMessage(message.id);
      const yes = await agreeTo(on, asked, message.id);
      on.questions.push(async () => {
        yes();
        await engine.erase(asked, false).catch(() => {});
        changes(on, () => {});
      });
    }],
    "says yes": [16, (on) => on.questions.shift()?.()],
    "imports a chat": [1.5, async (on) => {
      const [id, message, text] = [crypto.randomUUID(), crypto.randomUUID(), say("Imported")];
      const chat: Conversation = { id, title: text, createdAt: 1, updatedAt: 1, chosen: {}, messages: [{ role: "user", id: message, parentId: null, createdAt: 1, parts: [{ type: "text", text }] }] };
      const { imported } = await on.app.engine.importChats([chat], [], new AbortController().signal, () => {});
      if (imported) stored.set(message, { chat: id, text });
    }],
    "exports": [5, (on) => exported(on)],
    "opens the app again": [3, restart],
    "changes the key": [1.5, async (on) => {
      if (!on.state.up) return;
      // With something that was deleted before.
      const chat = one(listed(on));
      if (chat && !on.questions.length) {
        const asked = await on.app.engine.asked([chat.id]);
        await ask(on, asked, () => on.app.engine.remove(chat.id, asked));
        await on.questions.pop()!();
        await settled();
      }
      const next = await holdKey(newAccountKey(), { vault: VAULT, version: key.version + 1 });
      const there = () => [...model.rows.values()].flatMap(({ id, deleted }) => deleted ? [] : id);
      const wraps = await another().wrapFor(next);
      const before = key;
      if (mistake === "a new key leaves out what was deleted") for (const chat of Object.keys(wraps)) if (!there().includes(chat)) delete wraps[chat];
      // As the service, which wants one for every chat there is.
      if (there().some((chat) => !wraps[chat])) return;
      model.rotate(next.version, wraps);
      for (const { row } of model.hidden()) if (row && row.key_version !== next.version) wrong.push(`${row.id} was deleted, and cannot be brought back with the new key`);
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
    // For what is new, and it is said.
    "takes the place of what is hidden": [0.7, () => {
      if (!model.hidden().length) return;
      model.evict(1 + below(3));
      early = true;
      forgetLost();
    }],
    "keeps a backup": [2, () => { backups.push(model.backup()); }],
    "is restored from a backup": [0.7, () => {
      const back = one(backups);
      if (!back) return;
      back();
      // What came after it is not at the service any more. Nobody was promised that.
      forgetLost();
      last.clear();
      for (const { id, seq } of model.rows.values()) last.set(id, seq);
    }],
  };
  /** Something had to go early. */
  let early = false;
  const hasPicture = (id: string) => model.blobs.has(id) || model.hidden().some(({ image }) => image?.id === id);
  /** What nobody can be promised any more. */
  const forgetLost = () => { for (const [id, { chat, picture }] of stored) if (!isKept(id, chat)) stored.delete(id); else if (picture && !hasPicture(picture)) stored.set(id, { ...stored.get(id)!, picture: undefined }); };
  /** Whether it can be read, or brought back. */
  const isKept = (id: string, chat: string) => {
    const text = stored.get(id)?.text;
    const reads = (record?: Stored) => { try { return Boolean(record?.ciphertext) && textOf(decodeMessage(contentOf(record!))) === text; } catch { return false; } };
    return reads(model.records.get(id)) || model.hidden().some((one) => one.records.some((record) => record.id === id && record.chat_id === chat && reads(record)));
  };
  /** A copy of everything says what is missing, or nothing is. */
  const exported = async (on: typeof devices[number]) => {
    const { engine } = on.app;
    // What comes while it is read may be in it or not.
    const there = new Set([...model.rows.values()].filter((row) => !row.deleted && !row.binned_until && model.records.has(row.id)).map(({ id }) => id));
    // So is one that was deleted there, which is under way or is just being refused.
    const removing = (await on.values.entriesOf("waiting/")).filter(([, note]) => note.includes('"remove"') && !note.includes('"done"')).map(([key]) => key.slice("waiting/".length));
    for (const id of removing) there.delete(id);
    const shown = listed(on).filter((chat) => !isBusy(chat));
    const whole = await engine.readWhole();
    const { partial, unread, waiting, unknown, heard } = whole;
    const chats = mistake === "exports nothing without a connection" && !heard ? [] : whole.chats;
    // Without a connection it has what this device has, and names the rest.
    for (const { id, title } of shown) {
      if (chats.some((chat) => chat.id === id) || !listed(on).some((chat) => chat.id === id)) continue;
      // Without the file that has its key nothing of it opens.
      const pictures = new Set((await on.values.keysOf(`blob/${id}/`)).map((key) => key.split("/")[2]!));
      const has = await on.values.getItem(`chat/${id}`) !== null && (await on.values.entriesOf(`record/${id}/`)).some(([key, value]) => {
        try {
          // A message whose picture is only at the service does not open without it. Then the chat is named.
          return !key.endsWith(`/${id}`) && decodeMessage(contentOf({ ciphertext: value.split(" ")[1] } as Stored)).parts.every((part) => part.type !== "image" || pictures.has(part.id));
        } catch {
          return false;
        }
      });
      if (has || !unread.some((chat) => chat.id === id)) wrong.push(`device ${on.name} exported all without ${title}, which it ${has ? "has" : "did not name"}`);
    }
    for (const chat of chats) {
      if (partial.has(chat.id) || engine.state().history.unsaved || isBusy(chat)) continue;
      const own = wordsIn;
      if (!ever.get(chat.id)?.has(own(chat))) wrong.push(`device ${on.name} exported ${chat.title} as whole with ${own(chat) || "nothing"}, which it never was`);
    }
    if (!heard || partial.size || unread.length || unknown || waiting || !on.state.up) return;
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
    // A reply that the service has whole is as good as told.
    for (const record of model.records.values()) { const text = replyIn(record); if (text && !stored.has(record.id)) stored.set(record.id, { chat: record.chat_id, text }); }
    // Other devices can keep asking in the background during this step.
    for (const device of devices) {
      const asked = device.asked();
      if (asked > 400) wrong.push(`device ${device.name} asked ${asked} times in one step`);
    }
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
  // Everything that was said to be stored can be read, or is brought back with a press.
  const first = devices[0]!.app.engine;
  for (const [id, { chat, text }] of stored) if (!wrong.length && !isKept(id, chat)) wrong.push(`${text} of ${chat} was stored, and is gone`);
  const reads = (id: string, text: string) => { try { return textOf(decodeMessage(contentOf(model.records.get(id)!))) === text; } catch { return false; } };
  const press = async (wanted: (entry: RemovedEntry) => unknown) => {
    for (const entry of (await first.removed()).entries) {
      if (!wrong.length && wanted(entry)) await first.bringBack(entry).catch((error) => { wrong.push(`${entry.message?.text ?? entry.title} of ${entry.chat} is offered, and does not come back: ${error}`); });
    }
  };
  if (!wrong.length && early && !(await first.removed()).evicted) wrong.push("something had to go early, and nobody is told");
  await press(({ message }) => !message);
  await press(({ message }) => message && stored.get(message.id)?.text === message.text && !reads(message.id, message.text));
  for (const [id, { chat, text, picture }] of stored) {
    if (wrong.length) break;
    if (!reads(id, text)) wrong.push(`${text} of ${chat} did not come back`);
    else if (picture && !model.blobs.has(picture)) wrong.push(`the picture of ${text} did not come back`);
  }
  for (const on of devices) on.app.end();
  return wrong.length ? `Seed ${seed}: ${wrong.join("; ")}\n${log.join("\n")}` : undefined;
}

test("the mistakes that were made on purpose are found", async () => {
  const mistakes: Mistake[] = [
    "deletes whatever is there", "erases whatever is there", "exports nothing without a connection",
    "a new key leaves out what was deleted", "a message comes back without its pictures", "a reply that was erased is not kept",
  ];
  const missed = await Promise.all(mistakes.map(async (mistake) => {
    // Some need more luck. It ends with the first that finds it.
    for (let seed = FIRST; seed < FIRST + 5 * COUNT; seed++) if (await run(seed, mistake)) return [];
    return mistake;
  }));
  expect(missed.flat()).toEqual([]);
}, 120_000);

test("whatever people do on three devices, and whatever goes wrong, nothing goes that nobody was asked about, and what is missing is said", async () => {
  const failed: string[] = [];
  // A chat that looked whole without a message, and two restores of the same backup.
  const seeds = [...Array.from({ length: COUNT }, (_, at) => FIRST + at), 9290, 39062201];
  const lane = async () => { for (let seed; (seed = seeds.shift()) !== undefined;) { const wrong = await run(seed); if (wrong) failed.push(wrong); } };
  await Promise.all(Array.from({ length: 8 }, lane));
  expect(failed.length ? failed.sort((a, b) => a.length - b.length)[0] : "").toBe("");
}, 120_000);
