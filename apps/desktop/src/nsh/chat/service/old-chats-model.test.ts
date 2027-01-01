import { expect, test } from "nsh/test";
import { toJson } from "../engine/history";
import { readExport } from "../engine/import";
import { device } from "../engine/old-chats-device";
import { history, type OldData, required, openedChat, said } from "../engine/old-chats-fixture";
import { type ChatStorage, memoryStorage, memoryValues } from "../engine/storage";
import { activePath, textOf, versionsOf } from "../engine/tree";
import { offered } from "../engine/trial";
import { type Conversation, type Message } from "../engine/types";
import { type Bytes, fromBase64, fromUtf8, toBase64, utf8 } from "./bytes";
import { type RecordCipher, Unanswered } from "./channel";
import { vaultChats } from "./chats";
import { holdKey, newAccountKey } from "./keys";
import { modelService, wired } from "./model-service";

offered.oldChats = true;

const FIRST = 1;
const COUNT = 24;
const STEPS = 9;
const VAULT = "01941a00-0000-7000-8000-000000000001";
const PNG = fromBase64("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==");

/** The same numbers for the same seed: mulberry32. */
const dice = (seed: number) => () => {
  seed = seed + 0x6d2b79f5 | 0;
  let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
  t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
  return ((t ^ t >>> 14) >>> 0) / 2 ** 32;
};
/** Hides nothing, but opens only what was sealed for that very place. */
const sealAt = async (_key: Uint8Array, place: object, content: Uint8Array) => utf8(`${JSON.stringify(place)}\n${fromUtf8(content)}`);
const openAt = async (_key: Uint8Array, place: object, content: Uint8Array): Promise<Bytes> => {
  const [at, ...rest] = fromUtf8(content).split("\n");
  if (at !== JSON.stringify(place)) throw new Error("This was sealed for another place.");
  return utf8(rest.join("\n"));
};
const cipher = { sealRecord: sealAt, openRecord: openAt, sealBlob: sealAt, openBlob: openAt } as RecordCipher;
const copied = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Plain reference. Each path is written out separately, with its visible sibling index. */
interface Line { text: string; parent: string; role: string; model: string; order: number; picture: string }
interface View { title: string; selected: string[]; lines: Line[] }
const sorted = (lines: Line[]) => lines.sort((a, b) => a.text.localeCompare(b.text) || a.parent.localeCompare(b.parent));
function view(chat: Conversation): View {
  const messages = new Map(chat.messages.map((m) => [m.id, m]));
  const path = (parent: string | null): string => {
    const names: string[] = [];
    while (parent) {
      if (names.length > messages.size) throw new Error("Cycle");
      const message = required(messages.get(parent));
      names.unshift(textOf(message));
      parent = message.parentId;
    }
    return names.join("/");
  };
  const lines = chat.messages.filter((m) => !m.erased).map((m) => ({
    text: textOf(m), parent: path(m.parentId), role: m.role,
    model: m.role === "assistant" ? m.model : "", order: versionsOf(chat, m).findIndex(({ id }) => id === m.id),
    picture: m.parts.flatMap((part) => part.type === "image" ? part.dataUrl : []).join(),
  }));
  return { title: chat.title, selected: activePath(chat).map(textOf), lines: sorted(lines) };
}
function sample(version: number, seed: number) {
  const title = "Trip " + seed + "-" + version;
  const town = "Lisbon " + version;
  const model = "model/" + seed;
  const photo = (seed + version) % 2 ? PNG : fromBase64("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=");
  const question = said("q", null, "user", "Where?", { files: [{ type: "image", id: "p" }] });
  const branch = (answer: string) => history(question, said("a", "q", "assistant", answer, { model }), said("b", "a", "user", "More?"), said("c", "b", "assistant", answer + " details", { model }));
  const data: OldData = { chats: [openedChat("trip", title, branch(town), { history: branch("Paris") })], bytes: { p: photo },
    manifest: { parts: 2 }, unread: [{ id: "other", part: 2 }] };
  const user = (text: string, parent: string, picture = "") => ({ text, parent, role: "user", model: "", order: 0, picture });
  const reply = (text: string, parent: string, order = 0) => ({ text, parent, role: "assistant", model, order, picture: "" });
  const expected: View = { title, selected: ["Where?", town, "More?", town + " details"], lines: sorted([
    user("Where?", "", "data:image/png;base64," + toBase64(photo)), reply(town, "Where?"), reply("Paris", "Where?", 1),
    user("More?", "Where?/" + town), user("More?", "Where?/Paris"), reply(town + " details", "Where?/" + town + "/More?"), reply("Paris details", "Where?/Paris/More?"),
  ]) };
  return { title, expected, data };
}

const compare = (actual: View[], expected: View[]) => {
  const order = (a: View, b: View) => a.title.localeCompare(b.title);
  if (JSON.stringify(actual.sort(order)) !== JSON.stringify(expected.sort(order))) throw new Error(JSON.stringify({ actual, expected }));
};

async function run(seed: number) {
  const random = dice(seed);
  const files = [sample(0, seed), sample(1, seed), sample(2, seed)];
  const known = new Map<string, View>();
  const gone = new Set<string>();
  let model = modelService();
  const key = await holdKey(newAccountKey(), { vault: VAULT, version: 1 });
  let writes = Infinity;
  const open = async () => {
    const service = wired(async (method, path, body) => {
      if (method !== "GET" && writes-- <= 0) throw new Unanswered();
      return model.act(method, path, body);
    });
    const storage: ChatStorage = vaultChats({ service, key, cipher, copy: memoryValues() });
    // Pull explicitly at every observation instead of running a background poll.
    return device({ ...storage, changes: undefined });
  };
  let current = await open();
  const check = async () => {
    await current.engine.refreshList();
    await current.engine.readAll();
    compare(current.chats().map(view), [...known.values()]);
  };
  for (let step = 0; step < STEPS; step++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    const file = required(files[Math.floor(random() * files.length)]);
    const action = step === 0 ? 0 : Math.floor(random() * 9);
    const chat = current.chats()[0];
    if (action === 4 && chat) {
      current.engine.remove(chat.id, await current.engine.asked([chat.id]));
      await current.engine.saved();
      known.delete(chat.title);
      gone.add(chat.title);
      if (random() < 0.5) model.rows.delete(chat.id);
    } else if (action === 5 && chat) {
      const last = chat.messages.find((m) => textOf(m) === "Paris details");
      if (last) {
        current.engine.select(chat.id);
        await current.engine.erase(last.id, false);
        await current.engine.saved();
        const expected = required(known.get(chat.title));
        expected.lines = expected.lines.filter((one) => one.text !== "Paris details");
      }
    } else if (action === 6 && chat) {
      const all = await current.engine.readWhole();
      const backup = required(readExport(JSON.parse(toJson(all.chats, [], { instructions: "" }, 1, all.partial)), { newId: () => crypto.randomUUID(), now: 1, missing: () => "?" }));
      current.engine.dispose();
      model = modelService();
      gone.clear();
      current = await open();
      await current.engine.importChats(backup.chats, [], new AbortController().signal, () => {});
    } else {
      const other = action === 7 ? await open() : undefined;
      if (action === 8) writes = Math.floor(random() * 12);
      const take = (on: typeof current) => on.move(file.data, undefined, undefined, new Set(["trip"]));
      const [result] = await Promise.all([take(current), other && take(other)]);
      writes = Infinity;
      other?.engine.dispose();
      if (gone.has(file.title)) expect(result.leftOut[0]?.why).toBe("deleted");
      else if (result.whole) {
        expect(result.leftOut).toEqual([]);
        if (!known.has(file.title)) known.set(file.title, copied(file.expected));
      }
    }
    await check();
    current.engine.dispose();
    current = await open();
    await check();
  }
  current.engine.dispose();
}

test("whole chats match the reference after each step and after reopening", async () => {
  for (let seed = FIRST; seed < FIRST + COUNT; seed++) {
    try { await run(seed); } catch (error) { throw new Error("Seed " + seed + " " + String(error)); }
  }
}, 240_000);

test("the reference detects twelve independent mistakes in a reopened chat", async () => {
  const file = sample(1, 2);
  const storage = memoryStorage();
  const first = await device(storage);
  await first.move(file.data);
  first.engine.dispose();
  const reopened = await device(storage);
  const chat = await reopened.open();
  const actual = view(chat);
  compare([actual], [file.expected]);
  const lisbon = required(chat.messages.find((m) => textOf(m) === "Lisbon 1"));
  const paris = required(chat.messages.find((m) => textOf(m) === "Paris"));
  const question = required(chat.messages.find((m) => textOf(m) === "Where?"));
  const more = required(chat.messages.find((m) => m.parentId === lisbon.id));
  const alter = (text: string, change: (m: Message) => Message) => ({ ...chat, messages: chat.messages.map((m) => textOf(m) === text ? change(m) : m) });
  const mistakes: Conversation[] = [
    alter("Paris details", (m) => ({ ...m, parentId: more.id })),
    alter("Paris", (m) => ({ ...m, order: -1 })),
    alter("Paris", (m) => m.role === "assistant" ? { ...m, model: "other" } : m),
    alter("Where?", (m) => ({ ...m, parts: m.parts.map((part) => part.type === "image" ? { ...part, dataUrl: "other" } : part) })),
    alter("Where?", (m) => ({ ...m, parts: m.parts.filter((part) => part.type !== "image") })),
    { ...chat, messages: chat.messages.filter((m) => textOf(m) !== "Paris details") },
    { ...chat, messages: [...chat.messages, paris] },
    { ...chat, chosen: { ...chat.chosen, [question.id]: paris.id } },
    alter("Lisbon 1", (m) => ({ ...m, parts: [{ type: "text", text: "Paris" }] })),
    alter("Lisbon 1", (m) => ({ ...m, role: "user" })),
    { ...chat, title: "other" },
    alter("Lisbon 1 details", (m) => ({ ...m, erased: true })),
  ];
  for (const wrong of mistakes) expect(() => compare([view(wrong)], [file.expected])).toThrow();
  reopened.engine.dispose();
});

for (const action of ["remove", "bin"]) {
  test("offline " + action + " of an imported chat survives closing and reconnecting", async () => {
    const model = modelService();
    const key = await holdKey(newAccountKey(), { vault: VAULT, version: 1 });
    const copy = memoryValues();
    let offline = false;
    const service = wired(async (method, path, body) => {
      if (offline) throw new Unanswered();
      return model.act(method, path, body);
    });
    const open = () => {
      const storage = vaultChats({ service, key, cipher, copy });
      return device({ ...storage, changes: undefined }).then((on) => ({ ...on, storage }));
    };
    const first = await open();
    const file = sample(0, 42);
    await first.move(file.data);
    const chat = await first.open();
    const shown = await first.engine.asked([chat.id]);
    offline = true;
    if (action === "bin") await first.engine.bin(chat.id);
    else first.engine.remove(chat.id, shown);
    await new Promise((resolve) => setTimeout(resolve, 100));
    first.engine.dispose();
    const mid = await open();
    const during = mid.chats().filter((c) => !c.binnedUntil);
    mid.engine.dispose();
    offline = false;
    const last = await open();
    await last.storage.delivered?.();
    await last.engine.refreshList();
    expect([during.length, last.chats().filter((c) => !c.binnedUntil).length]).toEqual([0, 0]);
    expect((await last.move(file.data)).leftOut[0]?.why).toBe(action === "bin" ? "binned" : "deleted");
    last.engine.dispose();
  });
}
