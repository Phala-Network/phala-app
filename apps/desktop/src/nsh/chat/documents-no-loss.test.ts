// The writer's journal is independent of the sessions. Each word has a unique name.
// A successful write must extend the text it replaces. Only an explicit deletion of
// the revision on screen may take its words away. Run a failing seed with FIRST.
import { expect, test } from "nsh/test";
import { createDocuments, type Pen } from "./engine/documents";
import { openWriting } from "./preview/writing";
import { createWrites, replaceOnce } from "./engine/document-writes";
import type { FolderResult, FolderStep, Turn } from "./engine/types";
import { createChatEngine } from "./engine/engine";
import { uuidv7 } from "./engine/ids";
import { idleService } from "./engine/fake-service";
import { type DeletedDocument, type DocumentRecord, documentRecords } from "./engine/records";
import { sealedStorage } from "./engine/sealed";
import { type ChatRecord, type ChatStorage, inTurns, memoryStorage, memoryValues, plainStorage, RevisionConflict } from "./engine/storage";
import { decode, recordsOf, type StoredDocument } from "./engine/stored";
import { ChatError } from "./engine/types";

const FIRST = 1;
const COUNT = 30;
const chat = "chat";
const source = { chat, from: "reply", text: "Letter" };
function check(ok: unknown, why: string): asserts ok {
  if (!ok) throw new Error(why);
}
const first = <T>(all: readonly T[]) => {
  const item = all[0];
  check(item, "Nothing listed");
  return item;
};
const latch = () => {
  let release = () => {};
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
};
const denied = async (work: Promise<unknown>) => {
  try { await work; } catch (error) {
    if (error instanceof RevisionConflict || error instanceof ChatError) return true;
    throw error;
  }
  return false;
};

function device(disk = memoryStorage()) {
  const locks = inTurns();
  const held = new Map<string, string>();
  const state = { full: false, readOnly: false, disk };
  let page = 0;
  function connect() {
    const name = String(++page);
    let lost = latch();
    const storage: ChatStorage = {
      ...disk,
      write: async (record) => {
        if (state.full) throw new Error("Disk full");
        await disk.write(record);
      },
      remove: async (shown) => {
        if (state.readOnly) throw new Error("Read only");
        await disk.remove(shown);
      },
      alone: (key, work, how) => locks(key, async () => {
        held.set(key, name);
        try { await Promise.race([work(), lost.wait]); } finally { held.delete(key); }
      }, how),
      holder: async (key) => held.get(key),
    };
    return { storage, lose: () => { lost.release(); lost = latch(); } };
  }
  return Object.assign(state, { connect });
}

// One service. Each write checks its revision atomically, and the previous revision
// stays in Recently deleted for seven days unless evicted first.
async function model() {
  const base = memoryStorage();
  for (const record of recordsOf({
    id: chat, title: "Letter", createdAt: 0, updatedAt: 0, chosen: {}, messages: [
      { role: "user", id: "ask", parentId: null, parts: [{ type: "text", text: "Write" }], createdAt: 0 },
      { role: "assistant", id: source.from, parentId: "ask", parts: [{ type: "text", text: source.text }], createdAt: 1,
        model: "m", status: "done", responses: [], run: { id: "r", at: 1, cursor: 1, state: "over" } },
    ],
  })) await base.write(record);
  const history: (ChatRecord & { at: number })[] = [];
  const errors: string[] = [];
  const turn = inTurns();
  const state = { bin: false, gone: false, day: 0, restoring: "", deleting: "" };
  const valueOf = (record: ChatRecord) => decode<StoredDocument | { role: "document"; id: string; erased: true }>(record.data);
  const live = async () => (await base.records([chat])).flatMap((record) => {
    const value = valueOf(record);
    return value.role === "document" && !value.erased ? [{ chat, revision: record.revision, value }] : [];
  });
  const save = (old: ChatRecord) => history.unshift({ ...old, at: state.day });
  const storage: ChatStorage = {
    ...base,
    removed: async () => ({ chats: [], messages: history.filter(({ at }) => state.day - at < 7), evicted: false }),
    erase: async (key, erased) => {
      const before = await base.records([key]);
      await base.erase(key, erased);
      for (const record of before) if (erased.messages.some(({ id }) => id === record.id)) save(record);
    },
    write: (next) => turn("write", async () => {
      if (state.gone) throw new ChatError("notFound", "Gone");
      if (state.bin) throw new ChatError("binned", "In bin");
      if (new TextEncoder().encode(next.data).length + 41 > 1024 * 1024) throw new ChatError("tooLarge", "Too large");
      const old = await base.record(chat, next.id);
      if (!old && next.revision !== 1) throw new ChatError("conflict", "Missing record");
      await base.write(next);
      if (old) save(old);
      const value = valueOf(next);
      if (value.role !== "document") return;
      const before = old && valueOf(old);
      if (value.erased) {
        if (state.deleting !== next.id) errors.push("Unrequested deletion");
      } else if (before?.erased) {
        const previous = history.find((record) => record.id === next.id && record.revision === next.revision - 2);
        const earlier = previous && valueOf(previous);
        if (state.restoring !== next.id || !earlier || earlier.erased || value.text !== earlier.text) errors.push("Wrong restoration");
      } else if (before && !value.text.startsWith(before.text)) errors.push(`Replaced unseen words: ${before.text} with ${value.text}`);
    }),
  };
  const records = documentRecords(storage, () => true);
  const erase = async (shown: DocumentRecord) => {
    state.deleting = shown.value.id;
    try { return !await denied(records.erase(shown)); } finally { state.deleting = ""; }
  };
  const restore = async (shown: DeletedDocument) => {
    state.restoring = shown.value.id;
    try { return !await denied(records.restore(shown)); } finally { state.restoring = ""; }
  };
  const open = (on: ReturnType<typeof device>) => {
    const { storage: disk, lose } = on.connect();
    const life = new AbortController();
    const line = { online: true, writable: true, loseAnswer: false, accepted: async () => {} };
    const ask = () => { if (!line.online) throw new ChatError("network", "Offline"); };
    const remote = documentRecords({
      ...storage,
      records: async (...args) => { ask(); return storage.records(...args); },
      gone: async () => { ask(); return state.gone ? [chat] : []; },
      write: async (record) => {
        ask();
        if (!line.writable) throw new ChatError("network", "Write unavailable");
        await storage.write(record);
        await line.accepted();
        if (line.loseAnswer) {
          line.loseAnswer = false;
          throw new ChatError("network", "Lost answer");
        }
      },
    }, () => true);
    const docs = createDocuments(remote, disk, life.signal);
    return { docs, remote, lose, line, on, close: () => life.abort() };
  };
  return { storage, records, state, live, open, errors, erase, restore, history };
}

type World = Awaited<ReturnType<typeof model>>;
type Page = ReturnType<World["open"]>;

async function initial(world: World) {
  const page = world.open(device());
  const pen = page.docs.open(source);
  pen.change(pen.current().value.text, "Letter first");
  await pen.save();
  page.close();
  return first(await world.live());
}

async function recovery(local: string, remote: string) {
  const world = await model();
  const disk = device();
  const a = world.open(disk);
  const pen = a.docs.open(local && remote ? await initial(world) : source);
  pen.change(pen.current().value.text, local);
  await pen.note();
  disk.full = true;
  pen.change(pen.current().value.text, remote);
  a.line.accepted = async () => a.close();
  await pen.save();
  check(first(await world.live()).value.text === remote, "Full device stopped a service save");
  const b = world.open(disk);
  await b.docs.resume();
  check(!world.errors.length, world.errors.join());
  const texts = (await world.live()).map(({ value }) => value.text);
  check(texts.length === new Set([local, remote]).size && texts.includes(local) && texts.includes(remote), `Ambiguous recovery lost words: ${JSON.stringify({ local, remote, texts })}`);
  b.close();
}

test("a full disk and a crash before cleanup, in either order, including equal texts", async () => {
  for (const [a, b] of [[" one", " one two"], [" one two", " one"], [" one", " one"], ["", " changed"], [" changed", ""]] as const) {
    await recovery(a && "Letter first" + a, b && "Letter first" + b);
  }
});

test("the sealed session survives a closed window and only one of two others takes it", async () => {
  const raw = memoryValues();
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const disk = device(sealedStorage(plainStorage(raw), key));
  const world = await model();
  const [a, b, c] = [world.open(disk), world.open(disk), world.open(disk)];
  const pen = a.docs.open(source);
  expect(await raw.keys()).toEqual([]);
  pen.change(pen.current().value.text, "private sentence");
  await pen.note();
  expect(JSON.stringify(await raw.entriesOf("")).includes("private sentence")).toBe(false);
  b.line.online = c.line.online = false;
  await b.docs.resume();
  expect(b.docs.pending().length).toBe(0);
  a.close();
  await Promise.all([b.docs.resume(), c.docs.resume()]);
  const waiting = [...b.docs.pending(), ...c.docs.pending()];
  expect(waiting.map((item) => item.current().value.text)).toEqual(["private sentence"]);
  b.line.online = c.line.online = true;
  await first(waiting).save();
  expect(await raw.keys()).toEqual([]);
  b.close();
  c.close();
});

test("seed 28: repeated reply deletion and restore leave Written 10 in the chat after a full disk", async () => {
  const world = await model();
  const disk = device();
  const page = world.open(disk);
  const pen = page.docs.open(await initial(world));
  const start = async () => {
    const engine = createChatEngine({ transport: idleService(), storage: world.storage, account: "owner", device: memoryValues(), onChange: () => {} });
    await engine.load();
    engine.select(chat);
    await engine.readAll([chat]);
    return engine;
  };
  const [b, a2, a1] = [await start(), await start(), await start()];
  await b.erase(source.from, false);
  await b.saved();
  disk.full = true;
  await a2.erase(source.from, false);
  await a2.saved();
  const earlier = first((await a1.removed()).entries.filter(({ message }) => message?.id === source.from));
  await a1.bringBack(earlier);
  page.line.online = false;
  pen.change(pen.current().value.text, "Letter first Written 10");
  await pen.save();
  expect(pen.status()).toBe("unsafe");
  disk.full = false;
  await page.docs.flush();
  page.close();
  await a1.bringBack(earlier);
  const next = world.open(disk);
  await next.docs.resume();
  expect((await b.documents.list(chat)).map(({ value }) => value.text)).toEqual(["Letter first Written 10"]);
  expect(next.docs.pending().length).toBe(0);
  expect((await a1.removed()).entries.some(({ message }) => message?.text === "Letter first")).toBe(false);
  next.close();
  for (const engine of [b, a2, a1]) engine.dispose();
});

async function atLimit() {
  const world = await model();
  const one = await initial(world);
  for (let n = 1; n < 49; n++) await world.records.write({ ...one, revision: 0, value: { ...one.value, id: String(n) } });
  const a = world.open(device()), b = world.open(device());
  const write = (page: Page, text: string) => {
    const pen = page.docs.open(source);
    pen.change(pen.current().value.text, text);
    return pen;
  };
  const left = write(a, "Left"), right = write(b, "Right");
  // Both read 49 before either sends.
  const ready = latch();
  let count = 0;
  for (const page of [a, b]) {
    const list = page.remote.list;
    page.remote.list = async (...args) => {
      const seen = await list(...args);
      if (++count === 2) ready.release();
      await ready.wait;
      return seen;
    };
  }
  a.line.loseAnswer = true;
  await Promise.all([left.save(), right.save()]);
  check((await world.live()).length === 51, "Concurrent additions at 49");
  const extra = write(a, "Extra");
  await extra.save();
  check(extra.full() && extra.status() === "device" && (await world.live()).length === 51, "Did not stop at capacity");
  for (const page of [a, b]) {
    const pen = page.docs.open(one);
    pen.change(pen.current().value.text, one.value.text + (page === a ? " A" : " B"));
    await pen.save();
    check(pen.status() === "saved", "Blocked existing text or copy");
  }
  check((await world.records.list(chat)).length === 52, "Hid a document or refused a copy");
  check(!world.errors.length, world.errors.join());
  // After a lost answer, an already deleted addition must see the shell even at capacity.
  const saved = first((await world.live()).filter((item) => item.value.id === left.current().value.id));
  check(await world.erase(saved), "Deletion at capacity");
  await left.save();
  check(left.deleted() && !left.full(), "Capacity hid deletion");
  await extra.discard();
  a.close();
  b.close();
}

test("two devices at 49, edits and conflict copies even over 50", atLimit);

test("real limits refuse the whole edit, and Markdown can be longer than its visible text", async () => {
  const world = await model();
  const page = world.open(device());
  const pen = page.docs.open(source);
  const long = "字".repeat(100_000);
  expect(pen.change(pen.current().value.text, long)).toBe(true);
  expect(pen.change(pen.current().value.text, long + "a")).toBe(false);
  expect(pen.current().value.text).toBe(long);
  const markdown = "*字*".repeat(100_000);
  expect(pen.change(pen.current().value.text, markdown, 100_000)).toBe(true);
  expect(pen.change(pen.current().value.text, markdown + "*", 100_000)).toBe(false);
  await pen.save();
  expect(first(await world.live()).value.text.length).toBe(300_000);
  page.close();
});

test("a key during a save reaches the device before the service answers", async () => {
  const world = await model();
  const disk = device();
  const page = world.open(disk);
  const pen = page.docs.open(source);
  const sent = latch(), answer = latch();
  page.line.accepted = () => { sent.release(); return answer.wait; };
  pen.change(pen.current().value.text, "First");
  const writing = pen.save();
  await sent.wait;
  pen.change(pen.current().value.text, "First second");
  await pen.note();
  page.close();
  answer.release();
  await writing;
  const next = world.open(disk);
  await next.docs.resume();
  expect((await world.live()).map(({ value }) => value.text).sort()).toEqual(["First", "First second"]);
  next.close();
});

test("a binned chat waits and a chat gone for good leaves no sessions", async () => {
  const world = await model();
  const disk = device();
  const page = world.open(disk);
  const pen = page.docs.open(await initial(world));
  world.state.bin = true;
  pen.change(pen.current().value.text, "Letter first next");
  await pen.save();
  expect(pen.status()).toBe("device");
  world.state.gone = true;
  await page.docs.resume();
  expect(page.docs.pending().length).toBe(0);
  expect(await disk.disk.heads()).toEqual([]);
  page.close();
});

// Force a vulnerable interval before the random walk so rare interleavings are
// exercised in CI too. The same assertions apply when they recur by chance.
async function opening(seed: number) {
  switch (seed % 7) {
    case 0: return recovery("Letter first early", "Letter first early later");
    case 1: return recovery("Letter first early later", "Letter first early");
    case 2: return atLimit();
  }
  const world = await model();
  const one = await initial(world);
  const disk = device();
  const a = world.open(disk), b = world.open(device());
  const mine = a.docs.open(one);
  mine.change(mine.current().value.text, "Letter first mine");
  if (seed % 7 === 3) {
    await world.erase(one);
    const old = first(await world.records.deleted(chat));
    await mine.save();
    check(mine.deleted() && !(await world.live()).length, "Automatic return after deletion");
    check(await world.restore(old), "Missing restore");
    const edit = b.docs.open(first(await world.live()));
    edit.change(edit.current().value.text, "Letter first next");
    await edit.save();
    check(!await world.erase(one), "Stale deletion succeeded");
    check(await world.erase(first(await world.live())), "Fresh deletion refused");
    check(!await world.restore(old), "Stale list restored over a later deletion");
    const latest = first(await world.records.deleted(chat));
    check(latest.value.text === "Letter first next", "Wrong revision in list");
    world.state.day += 7;
    check(!await world.restore(latest), "Expired text came back");
    await mine.keep();
    check(first(await world.live()).value.text === "Letter first mine", "Lost manual copy");
  } else if (seed % 7 === 4) {
    const theirs = b.docs.open(one);
    theirs.change(theirs.current().value.text, "Letter first theirs");
    await theirs.save();
    const target = first(await world.live());
    mine.receive(target);
    check(mine.current().value.text === "Letter first mine", "Unsent words replaced");
    a.line.loseAnswer = true;
    await mine.save();
    const saved = first((await world.live()).filter(({ value }) => value.text === "Letter first mine"));
    check(saved.value.copy && saved.value.id !== one.value.id, "Foreign edit overwritten");
    a.close();
    const next = world.open(disk);
    await next.docs.resume();
    check((await world.live()).length === 2 && !next.docs.pending().length, "Copy id lost on restart");
    next.close();
  } else if (seed % 7 === 5) {
    a.line.loseAnswer = true;
    await mine.save();
    mine.change(mine.current().value.text, "Letter first mine later");
    await mine.save();
    const live = await world.live();
    check(live.length === 1 && first(live).value.text === "Letter first mine later", "Lost reply split the live writer");
    const other = b.docs.open(one);
    other.receive(first(live));
    check(other.current().value.text === "Letter first mine later", "Clean window stayed stale");
  } else {
    await mine.note();
    const next = world.open(disk);
    next.line.online = false;
    await next.docs.resume();
    check(!next.docs.pending().length, "Took a live session");
    a.lose();
    await next.docs.resume();
    const taken = first(next.docs.pending());
    mine.change(mine.current().value.text, "Letter first mine A");
    taken.change(taken.current().value.text, "Letter first mine B");
    next.line.online = true;
    await taken.save();
    await mine.save();
    const both = (await world.live()).map(({ value }) => value.text).sort();
    check(both.length === 2 && both[0]?.endsWith(" A") && both[1]?.endsWith(" B"), "Lost lock overwrote another writer");
    next.close();
  }
  check(!world.errors.length, world.errors.join());
  a.close();
  b.close();
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const texts = async (world: World) => (await world.live()).map(({ value }) => value.text).sort();

/** Let the other window act after the save starts but before the service sees it. */
async function duringSave(page: Page, pen: Pen, act: () => Promise<void>) {
  const sending = latch(), proceed = latch();
  const write = page.remote.write;
  page.remote.write = async (record) => {
    page.remote.write = write;
    sending.release();
    await proceed.wait;
    await write(record);
  };
  const work = pen.save();
  try {
    await Promise.race([sending.wait, work.then(() => { throw new Error("Save did not start"); })]);
    await act();
  } finally {
    proceed.release();
    await work;
    page.remote.write = write;
  }
}

async function overlap(seed: number) {
  const world = await model();
  const disk = device();
  const a = world.open(disk);
  const one = await initial(world);
  const pen = a.docs.open(one);
  const phone = world.open(device());
  try {
    switch (seed % 6) {
      case 1: {
        a.line.online = false;
        pen.change(pen.current().value.text, "Letter first offline");
        await a.docs.flush();
        for (let n = 0; n < 6; n++) {
          a.lose();
          await tick();
          await a.docs.resume();
        }
        const left = (await disk.disk.heads()).length;
        const listed = a.docs.pending().length;
        a.line.online = true;
        await a.docs.flush();
        const count = (await world.live()).length;
        check(left === 1 && listed === 1 && count === 1, `Six lost locks left ${left} sessions, ${listed} pens, ${count} documents`);
        break;
      }
      case 2: {
        const asked = pen.current().value.text;
        const answer = latch();
        const passage = answer.wait.then(() => pen.change(asked, asked + " AI"));
        const other = phone.docs.open(one);
        other.change(other.current().value.text, asked + " phone");
        await other.save();
        pen.receive(first(await world.live()));
        answer.release();
        const accepted = await passage;
        await pen.save();
        check(!accepted && first(await texts(world)) === asked + " phone", "Stale AI passage replaced the phone text");
        break;
      }
      case 3: {
        a.line.online = false;
        await withClock(async (advance) => {
          for (let key = 0; key < 6; key++) {
            pen.change(pen.current().value.text, pen.current().value.text + "x");
            await advance(200);
          }
          check((await disk.disk.heads()).length === 1, "Steady typing never reached the device");
          a.close();
          const next = world.open(disk);
          await next.docs.resume();
          check(first(await texts(world)) === "Letter firstxxxxxx", "Last due key did not survive closing");
          next.close();
        });
        break;
      }
      case 4: {
        pen.change(one.value.text, "Letter first one");
        await duringSave(a, pen, async () => {
          check(pen.change("Letter first one", "Letter first one two"), "Refused key during a save");
        });
        check(pen.current().value.text === "Letter first one two", "Later words left the screen");
        await a.docs.flush();
        const all = await texts(world);
        check(all.length === 1 && all[0] === "Letter first one two", "Later words never stored");
        break;
      }
      case 5: {
        pen.change(one.value.text, "Letter first A");
        const b = world.open(disk);
        try {
          await duringSave(a, pen, async () => {
            a.lose();
            await tick();
            b.line.online = false;
            await b.docs.resume();
            const taken = first(b.docs.pending());
            check(taken.change("Letter first A", "Letter first A B"), "Lost takeover text");
            b.line.online = true;
            await taken.save();
          });
          const all = await texts(world);
          check(all.includes("Letter first A B") && all.length <= 2, "Late write lost or multiplied takeover text");
          check(!world.errors.length, world.errors.join());
        } finally { b.close(); }
        break;
      }
      case 0: {
        const other = phone.docs.open(one);
        other.change(one.value.text, "Letter first P1");
        await other.save();
        pen.receive(first(await world.live()));
        check(pen.current().value.text === "Letter first P1", "Clean pen did not follow");
        other.change("Letter first P1", "Letter first P1 P2");
        await other.save();
        pen.change("Letter first P1", "Letter first P1 L1");
        await pen.save();
        const all = await texts(world);
        check(all.length === 2 && all.includes("Letter first P1 P2") && all.includes("Letter first P1 L1"), "Receive adopted the other writer's session");
        break;
      }
    }
  } finally {
    a.close();
    phone.close();
  }
}

// Losing a lock can leave two windows with the same text. Losing another
// while the disk is full must leave the one durable record recoverable.
async function handoff(seed: number) {
  const world = await model();
  const disk = device();
  if (seed % 3 === 0) {
    disk.disk.heads = async () => { throw new Error("Unreadable"); };
    const page = world.open(disk);
    check(await page.docs.waits(), "Sign-out trusted an unreadable device");
    page.close();
    return;
  }
  const a = world.open(disk);
  const one = await initial(world);
  const pen = a.docs.open(one);
  a.line.online = false;
  pen.change(one.value.text, "Letter first kept");
  await a.docs.flush();
  disk.full = true;
  for (let n = 0; n < seed % 3; n++) {
    a.lose();
    await tick();
    await a.docs.resume();
    check(a.docs.pending().length === 1, "Recovered the pen's own previous record");
  }
  a.close();
  disk.full = false;
  const b = world.open(disk);
  await b.docs.resume();
  check(first(await texts(world)) === "Letter first kept", "Removed the only durable record before replacement");
  b.close();
}

async function play(seed: number, log: string[]) {
  let state = seed * 7919;
  const below = (max: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * max);
  };
  const pick = <T>(all: readonly T[]) => all[below(all.length)];
  const world = await model();
  const start = await initial(world);
  const a = device(), b = device();
  const open = (on: typeof a, document: DocumentRecord) => {
    const page = world.open(on);
    return { ...page, pen: page.docs.open(document), old: [] as DeletedDocument[] };
  };
  const pages = [open(a, start), open(a, start), open(b, start)];
  const required = new Set<string>();
  const words = (text: string) => text.split(" ").filter((word) => word.startsWith("#"));
  const seen = (pen: Pen) => pen.current().value.text;
  const type = (pen: Pen, name: string) => {
    check(pen.change(pen.current().value.text, seen(pen) + " " + name), "Refused ordinary key");
    required.add(name);
  };
  for (let step = 0; step < 50; step++) {
    const index = below(3);
    const page = pages[index];
    check(page, "Missing window");
    const { pen, on, docs, line } = page;
    const action = below(23);
    log.push(index + "/" + action);
    switch (action) {
      case 0: case 1: case 2: case 3: case 4:
        if (!pen.deleted()) type(pen, "#" + step);
        break;
      case 5:
        await pen.save();
        if (!pen.deleted() && line.online) type(pen, "#ai" + step);
        break;
      case 6: line.loseAnswer = true; await pen.save(); break;
      case 7: line.online = !line.online; break;
      case 8: on.full = !on.full; break;
      case 9: world.state.bin = !world.state.bin; break;
      case 10: if (line.online) page.old = await page.remote.deleted(chat); break;
      case 11: {
        const old = pick(page.old);
        if (old && line.online) {
          const current = await world.storage.record(chat, old.value.id);
          const ok = await world.restore(old);
          if (ok) check(current?.revision === old.shell, "Stale restore");
        }
        break;
      }
      case 12: {
        const shown = pen.current();
        if (line.online && pen.status() === "saved" && shown.revision && await world.erase(shown)) {
          for (const word of words(shown.value.text)) required.delete(word);
          page.old = await page.remote.deleted(chat);
          page.pen = docs.open(source);
        }
        break;
      }
      case 13: page.lose(); break;
      case 14: await docs.resume(); break;
      case 15: case 16: {
        // A normal close saves first. A kill can interrupt at either durable
        // checkpoint. Never excuse a word that has already reached one.
        if (action === 15) await docs.flush();
        if (docs.pending().some((one) => one.status() === "unsafe")) break;
        page.close();
        const replacement = open(on, pick(await world.live()) ?? start);
        pages[index] = replacement;
        await replacement.docs.resume();
        break;
      }
      case 17: {
        const item = pick(docs.pending().filter((one) => one.deleted()));
        if (!item) break;
        if (below(2)) await item.keep();
        else {
          for (const word of words(seen(item))) required.delete(word);
          await item.discard();
          if (pen === item) page.pen = docs.open(source);
        }
        break;
      }
      case 18: {
        const live = await world.live();
        for (const one of live) pen.receive(one);
        if (pen.status() === "saved" && below(2)) page.pen = docs.open(pick(live) ?? source);
        break;
      }
      case 19: await pen.note(); break;
      case 20: await pen.save(); break;
      case 21: case 22: {
        if (!line.online || pen.deleted() || pen.status() === "saved" || pen.full()) break;
        await duringSave(page, pen, async () => {
          if (action === 21) type(pen, "#during" + step);
          else {
            page.lose();
            await tick();
            const other = pages.find((candidate) => candidate !== page && candidate.on === on);
            await other?.docs.resume();
          }
        });
        break;
      }
    }
    check(!world.errors.length, world.errors.join());
  }
  // Reopen both devices. A page's memory is no evidence that a word survived.
  a.full = b.full = world.state.bin = false;
  for (const page of pages) {
    page.line.online = true;
    page.line.loseAnswer = false;
    await page.docs.flush();
    check(page.docs.pending().every((pen) => pen.status() === "device"), "Unsafe close");
    page.close();
  }
  const last = [world.open(a), world.open(b)];
  for (const page of last) await page.docs.resume();
  const live = await world.live();
  const found = new Set(live.flatMap(({ value }) => words(value.text)));
  for (const page of last) {
    const list = await page.remote.list(chat, true);
    check(JSON.stringify(list) === JSON.stringify(live), "Devices disagree");
    for (const item of page.docs.pending()) {
      check(item.deleted() || item.full(), "Unsent session after reconnect");
      for (const word of words(seen(item))) found.add(word);
    }
    page.close();
  }
  for (const word of required) check(found.has(word), "Lost " + word);
  check(!world.errors.length, world.errors.join());
}

test("every typed word survives in the chat or a listed session unless its reader deleted it", async () => {
  for (let seed = FIRST; seed < FIRST + COUNT; seed++) {
    // Yield between CI-sized batches during the longer local run.
    if (seed > FIRST && (seed - FIRST) % 30 === 0) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const log: string[] = [];
    try {
      await handoff(seed);
      await overlap(seed);
      await opening(seed);
      await play(seed, log);
    } catch (error) {
      throw new Error(`Seed ${seed}: ${String(error)}\nWindow/action: ${log.join(" ")}`);
    }
  }
}, 120_000);

async function withClock(work: (advance: (ms: number) => Promise<void>) => Promise<void>) {
  const set = globalThis.setTimeout, clear = globalThis.clearTimeout;
  let now = 0, timer = 0;
  const waits = new Map<number, { at: number; fire: () => void }>();
  globalThis.setTimeout = (fire, ms = 0) => {
    check(typeof fire === "function", "Unexpected timer");
    waits.set(--timer, { at: now + ms, fire: () => fire() });
    return timer;
  };
  globalThis.clearTimeout = (number) => {
    if (typeof number !== "number" || !waits.delete(number)) clear(number);
  };
  async function advance(ms: number) {
    now += ms;
    for (const [number, { at, fire }] of waits) if (now >= at) {
      waits.delete(number);
      fire();
    }
    await new Promise<void>((resolve) => set(resolve, 0));
  }
  try { await work(advance); } finally {
    globalThis.setTimeout = set;
    globalThis.clearTimeout = clear;
  }
}

test("300 ms on device, 10 s after the last key and 2 minutes even without a pause", async () => {
  const world = await model();
  const page = world.open(device());
  const pen = page.docs.open(source);
  await withClock(async (advance) => {
    pen.change(pen.current().value.text, "first");
    await advance(299);
    expect(pen.status()).toBe("unsafe");
    await advance(1);
    expect(pen.status()).toBe("device");
    pen.change(pen.current().value.text, "first next");
    await advance(9999);
    expect((await world.live()).length).toBe(0);
    await advance(1);
    expect(pen.status()).toBe("saved");
    for (let n = 0; n < 15; n++) {
      pen.change(pen.current().value.text, pen.current().value.text + " a");
      await advance(8000);
      expect(pen.status()).toBe(n === 14 ? "saved" : "device");
    }
    expect(first(await world.live()).revision).toBe(2);
  });
  page.close();
});

test("a failed discard stays listed until it can be removed", async () => {
  const world = await model();
  const disk = device();
  const page = world.open(disk);
  const original = await initial(world);
  const pen = page.docs.open(original);
  pen.change(pen.current().value.text, "Letter first mine");
  await world.erase(original);
  await pen.save();
  disk.readOnly = true;
  expect(await pen.discard().then(() => true, () => false)).toBe(false);
  expect(first(page.docs.pending()).deleted()).toBe(true);
  disk.readOnly = false;
  await pen.discard();
  expect(page.docs.pending().length).toBe(0);
  expect(await disk.disk.heads()).toEqual([]);
  page.close();
});

test("a reply beyond the limit can only get shorter until it fits", async () => {
  const world = await model();
  const page = world.open(device());
  const long = "a".repeat(120_000);
  const pen = page.docs.open({ ...source, text: long });
  const less = long.slice(1);
  expect(pen.change(long, long + "x")).toBe(false);
  expect(pen.change(long, less)).toBe(true);
  expect(pen.change(less, long)).toBe(false);
  expect(pen.change(less, long.slice(20_000))).toBe(true);
  page.close();
});

test("reopening uses the waiting pen and sign-out sees other windows' sessions", async () => {
  const world = await model();
  const disk = device();
  const a = world.open(disk), b = world.open(disk);
  const one = await initial(world);
  const pen = a.docs.open(one);
  expect(await a.docs.waits()).toBe(false);
  pen.change(one.value.text, "Letter first waiting");
  expect(await a.docs.waits()).toBe(true);
  expect(a.docs.open(one) === pen).toBe(true);
  await pen.note();
  expect(await b.docs.waits()).toBe(true);
  await pen.save();
  expect(await b.docs.waits()).toBe(false);
  a.close();
  b.close();
});

test("a device that stalls for two seconds cannot block the service or leave a late session", async () => {
  const world = await model();
  const disk = device();
  const started = latch(), release = latch();
  const write = disk.disk.write;
  disk.disk.write = async (record) => {
    started.release();
    await release.wait;
    await write(record);
  };
  const page = world.open(disk);
  const pen = page.docs.open(source);
  await withClock(async (advance) => {
    pen.change(source.text, "first");
    const saving = pen.save();
    await started.wait;
    await advance(1999);
    expect(pen.status()).toBe("unsafe");
    expect(await texts(world)).toEqual([]);
    await advance(1);
    expect(await texts(world)).toEqual(["first"]);
    expect(pen.status()).toBe("saved");
    await saving;
    page.line.online = false;
    pen.change("first", "first more");
    await pen.save();
    expect(pen.status()).toBe("unsafe");
    page.line.online = true;
    await pen.save();
    release.release();
    await advance(1);
    expect(await disk.disk.heads()).toEqual([]);
    expect(await texts(world)).toEqual(["first more"]);
  });
  page.close();
});

for (const losses of [1, 6]) test(`equal texts converge after losing a lock ${losses} time(s) across two windows`, async () => {
  const world = await model();
  const disk = device();
  const a = world.open(disk), b = world.open(disk);
  const one = await initial(world);
  const pen = a.docs.open(one);
  a.line.online = false;
  b.line.online = losses === 1;
  pen.change(one.value.text, "Letter first offline");
  await a.docs.flush();
  for (let n = 0; n < losses; n++) {
    const [lost, other] = n % 2 ? [b, a] : [a, b];
    lost.lose();
    await tick();
    await other.docs.resume();
    if (losses === 1) a.line.online = true;
    await lost.docs.resume();
  }
  a.line.online = b.line.online = true;
  await a.docs.flush();
  await b.docs.flush();
  expect(await texts(world)).toEqual(["Letter first offline"]);
  a.close();
  b.close();
});

test("a stalled device and a lost lock cannot repeat a refused write forever", async () => {
  const world = await model();
  const disk = device();
  const page = world.open(disk);
  const pen = page.docs.open(await initial(world));
  pen.change("Letter first", "Letter first a");
  page.line.loseAnswer = true;
  await pen.save();
  const started = latch();
  disk.disk.write = () => { started.release(); return new Promise<void>(() => {}); };
  await withClock(async (advance) => {
    pen.change("Letter first a", "Letter first a b");
    const waiting = pen.note();
    await started.wait;
    await advance(2000);
    await waiting;
  });
  page.lose();
  await tick();
  let writes = 0;
  const write = page.remote.write;
  page.remote.write = (record) => {
    // Bound a broken implementation too.
    if (++writes > 2) throw new Error("Repeated conflict");
    return write(record);
  };
  await pen.save();
  expect(writes <= 2).toBe(true);
  expect((await texts(world)).includes("Letter first a b")).toBe(true);
  page.close();
});

for (const slow of [false, true]) test(`a ${slow ? "slow" : "failed"} second read releases the closed window's lock`, async () => {
  const world = await model();
  const disk = device();
  const a = world.open(disk);
  a.line.online = false;
  const pen = a.docs.open(await initial(world));
  pen.change("Letter first", "Letter first left");
  await a.docs.flush();
  a.close();
  await tick();
  const heads = disk.disk.heads;
  const reading = latch();
  let reads = 0;
  disk.disk.heads = async () => {
    if (++reads === 2) {
      reading.release();
      if (slow) return new Promise<never>(() => {});
      throw new Error("Read failed");
    }
    return heads();
  };
  const b = world.open(disk), c = world.open(disk);
  await withClock(async (advance) => {
    const result = b.docs.resume().then(() => true, () => false);
    await reading.wait;
    if (slow) await advance(2000);
    expect(await result).toBe(false);
  });
  await (slow ? c : b).docs.resume();
  expect(await texts(world)).toEqual(["Letter first left"]);
  b.close();
  c.close();
});

test("the first paste counts letters without Markdown, also after receive", async () => {
  const world = await model();
  const page = world.open(device());
  const text = "**a** ".repeat(30_000);
  const longer = text + "b".repeat(50_000);
  const pen = page.docs.open({ ...source, text }, 60_000);
  expect(pen.change(text, longer, 110_000)).toBe(false);
  const other = page.docs.open({ ...source, text });
  expect(other.change(text, longer, 110_000)).toBe(false);
  const initialText = await initial(world);
  const next = page.docs.open(initialText);
  next.receive({ ...initialText, revision: 2, value: { ...initialText.value, text } });
  expect(next.change(text, longer, 110_000)).toBe(false);
  page.close();
});

test("a restored document opens separately from the deleted pen's waiting words", async () => {
  const world = await model();
  const page = world.open(device());
  const one = await initial(world);
  const pen = page.docs.open(one);
  pen.change(one.value.text, "Letter first waiting");
  await world.erase(one);
  await pen.save();
  await world.restore(first(await world.records.deleted(chat)));
  const restored = page.docs.open(first(await world.live()));
  expect(restored.current().value.text).toBe(one.value.text);
  expect(restored.deleted()).toBe(false);
  expect(page.docs.pending().map((item) => item.current().value.text)).toEqual(["Letter first waiting"]);
  page.close();
});

test("a chat edit accepts just one exact passage, including overlapping matches", () => {
  expect(replaceOnce("ababa", "aba", "z")).toBe(undefined);
  expect(replaceOnce("One", "one", "z")).toBe(undefined);
  expect(replaceOnce("One", "", "z")).toBe(undefined);
  expect(replaceOnce("A 💧 B", "💧", "$&")).toBe("A $& B");
});

async function writingRun(open = true, unsaved = false) {
  const world = await model();
  const original = await initial(world);
  const disk = device();
  const page = world.open(disk);
  const pen = unsaved ? page.docs.open(source) : page.docs.open(original);
  if (unsaved) pen.change(source.text, original.value.text);
  const turn: Turn = { id: crypto.randomUUID(), model: "writer", messages: [{
    role: "user", id: "question", parentId: null, createdAt: 2,
    parts: [{ type: "file", id: "attached", name: "Letter.md", text: original.value.text, size: 12, mediaType: "text/markdown" }],
  }] };
  const control = { enabled: true, lose: false, fetch: async () => {}, calls: 0, showing: pen };
  const results: FolderResult[] = [];
  const pending: FolderStep = { step: crypto.randomUUID(), name: "document_edit", input: { old: "first", text: "first edited" }, remaining_ms: 120_000 };
  const transport = idleService({
    async document(_run, token, _signal, result) {
      check(token === turn.document?.token, "A different proof was used");
      control.calls++;
      if (!result) { await control.fetch(); return { pending }; }
      if (control.lose) throw new ChatError("network", "Lost result");
      results.push(result);
      return {};
    },
  });
  const client = (on = disk, here = page) => {
    const life = new AbortController();
    const writes = createWrites(Promise.resolve(on.connect().storage), transport, () => control.enabled, {
      service: here.remote, source: () => open ? pen : undefined,
      pen: (record) => here === page && control.showing.current().value.id === record.value.id ? control.showing : here.docs.open(record),
      letters: (text) => text.length, show: () => {},
    }, life.signal);
    return { life, writes, answer: (shown = { name: pending.name, callId: pending.step }) => writes.answer(chat, source.from, turn.id, life.signal, shown) };
  };
  const owner = client();
  turn.document = await owner.writes.prepare(chat, turn);
  expect(turn.document?.open).toBe(open);
  return { world, owner, client, turn, pen, control, page, disk, pending, results };
}

test("two windows and two devices with a lost result apply one chat change and keep all three writers' words", async () => {
  const { world, owner, client, turn, pen, control, page, disk, results } = await writingRun();
  const other = device(), elsewhere = world.open(other);
  const second = elsewhere.docs.open(pen.current());
  const tab = client(), remote = client(other, elsewhere);
  await Promise.all([tab.answer(), remote.answer()]);
  expect(control.calls).toBe(0);
  control.fetch = async () => {
    pen.change("Letter first", "Letter first typed");
    second.change("Letter first", "Letter first elsewhere");
    await second.save();
  };
  control.lose = true;
  expect(await denied(owner.answer())).toBe(true);
  owner.life.abort();
  await disk.connect().storage.alone?.("window/write-" + turn.id, async () => {});
  page.close();
  control.lose = false;
  control.fetch = async () => {};
  const reopened = client(disk, world.open(disk));
  await reopened.answer();
  const live = await world.live();
  expect(live.map(({ value }) => value.text).sort()).toEqual(["Letter first edited typed", "Letter first elsewhere"]);
  expect(first(results).text).toBe(live.find(({ value }) => value.copy)?.value.id);
  expect(world.errors).toEqual([]);
  await reopened.writes.finish(turn.id);
  elsewhere.close();
});

test("a stale edit or whole rewrite is refused until the current words are read", async () => {
  const { owner, turn, pen, pending, results, world } = await writingRun();
  pen.change("Letter first", "Letter second");
  await owner.answer();
  expect(first(results).error).toBe("invalid");
  const ask = async (name: string, input: FolderStep["input"]) => {
    Object.assign(pending, { name, input, step: crypto.randomUUID() });
    await owner.answer();
    return results.at(-1);
  };
  expect((await ask("document_write", { text: "Overwrite" }))?.error).toBe("invalid");
  expect(pen.current().value.text).toBe("Letter second");
  expect((await ask("document_read", {}))?.text).toBe("Letter second");
  expect((await ask("document_write", { text: "Letter second revised" }))?.text).toBe(pen.current().value.id);
  expect(first(await world.live()).value.text).toBe("Letter second revised");
  await owner.writes.finish(turn.id);
});

test("closing and reopening the same draft during a reply keeps typing in the new editor", async () => {
  const { owner, turn, pen, page, control, world } = await writingRun();
  const reopened = page.docs.open(pen.current());
  control.showing = reopened;
  reopened.change("Letter first", "Letter first typed again");
  await owner.answer();
  expect(reopened.current().value.text).toBe("Letter first edited typed again");
  expect((await world.live()).map(({ value }) => value.text)).toEqual(["Letter first edited typed again"]);
  await owner.writes.finish(turn.id);
});

test("Stop, expiry and a disabled feature leave the draft alone", async () => {
  for (const reason of ["stop", "expired", "off"]) {
    const { owner, turn, control, pending, pen, results } = await writingRun();
    if (reason === "expired") pending.remaining_ms = 0;
    if (reason === "off") control.enabled = false;
    if (reason === "stop") control.fetch = () => owner.writes.finish(turn.id);
    await owner.answer();
    expect(results).toEqual([]);
    expect(pen.current().value.text).toBe("Letter first");
    await owner.writes.finish(turn.id);
  }
});

test("a new letter after reload cannot target another document or repeat a committed creation", async () => {
  const { world, owner, turn, client, disk, pending, results } = await writingRun(false);
  owner.life.abort();
  await disk.connect().storage.alone?.("window/write-" + turn.id, async () => {});
  const resumed = client(disk, world.open(disk));
  await resumed.answer();
  expect(first(results).error).toBe("unavailable");
  Object.assign(pending, { step: crypto.randomUUID(), name: "document_create", input: { text: "A new letter" } });
  await resumed.answer();
  await resumed.answer();
  expect(results[1]).toEqual(results[2]);
  expect((await world.live()).map(({ value }) => value.text).sort()).toEqual(["A new letter", "Letter first"]);
  await resumed.writes.finish(turn.id);
});

test("a chat change saved on the device is acknowledged while the service cannot save", async () => {
  const { owner, page, pen, results, world } = await writingRun();
  page.line.writable = false;
  await owner.answer();
  expect(pen.status()).toBe("device");
  expect(first(results).text).toBe(pen.current().value.id);
  page.line.writable = true;
  await page.docs.flush();
  expect(first(await world.live()).value.text).toBe("Letter first edited");
});

test("a failed or stalled device lock leaves plain questions available", async () => {
  const base = memoryStorage();
  for (const alone of [async () => { throw new Error("Lock failed"); }, () => latch().wait]) {
    const writes = createWrites(Promise.resolve({ ...base, alone }), idleService({ document: async () => ({}) }), () => true, {
      service: documentRecords(base, () => true), source: () => undefined, pen: () => undefined, letters: (text) => text.length, show: () => {},
    }, new AbortController().signal);
    const turn: Turn = { id: crypto.randomUUID(), model: "m", messages: [
      { role: "user", id: "q", parentId: null, createdAt: 1, parts: [{ type: "text", text: "Hello" }] },
    ] };
    await withClock(async (advance) => {
      const prepared = writes.prepare(chat, turn);
      await advance(0);
      await advance(2000);
      expect(await prepared).toBe(undefined);
      expect(writes.owns(turn.id)).toBe(false);
    });
  }
});

test("the app refuses a different step or operation than the one announced", async () => {
  for (const mismatch of ["name", "id"]) {
    const { owner, turn, pen, results, pending } = await writingRun();
    await owner.answer({ name: mismatch === "name" ? "document_read" : pending.name, callId: mismatch === "id" ? crypto.randomUUID() : pending.step });
    expect(pen.current().value.text).toBe("Letter first");
    expect(results.some(({ error }) => !error)).toBe(false);
    await owner.writes.finish(turn.id);
  }
});

test("a rich draft falls back to the exact Markdown and keeps Undo for unsupported content", async () => {
  for (const extra of ["$$x^2$$", "![a](https://example.com/a.png)", "Word[^1]\n\n[^1]: note", "<b>x</b>"]) {
    const { owner, pen, pending, world } = await writingRun();
    const before = pen.current().value.text;
    const next = before + "  \r\n\r\n" + extra + "\r\n";
    const writing = openWriting(before);
    check(writing, "No rich editor");
    pen.connect({ settle: () => {}, apply: (text) => writing.revise(text) });
    Object.assign(pending, { name: "document_write", input: { text: next } });
    await owner.answer();
    expect(first(await world.live()).value.text).toBe(next);
    expect(pen.previousEdit()).toBe(before);
    writing.dispose();
  }
});

test("a pending edit waits until the input method commits the word", async () => {
  const { owner, pen, results, world } = await writingRun();
  pen.composition({ composing: true });
  const pending = owner.answer();
  await tick();
  expect(results).toEqual([]);
  expect(pen.change("Letter first", "Letter first 中文")).toBe(true);
  pen.composition({ composing: false });
  await pending;
  expect(first(await world.live()).value.text).toBe("Letter first edited 中文");
});

test("a draft first saved and then deleted after Send cannot be reopened by the reply", async () => {
  const { owner, world, pen, control, page, results } = await writingRun(true, true);
  await pen.save();
  expect(await world.erase(pen.current())).toBe(true);
  control.showing = page.docs.open(first(await world.live()));
  await owner.answer();
  expect(first(results).error).toBe("unavailable");
  expect(page.docs.pending().length).toBe(0);
});

test("startup removes expired write journals only after their window is gone", async () => {
  const { client, disk, owner, turn } = await writingRun();
  const expired = uuidv7(Date.now() - 26 * 60 * 60_000);
  const recent = uuidv7(Date.now() - 5 * 60_000);
  for (const id of [expired, recent]) {
    await owner.writes.prepare(chat, { ...turn, id, document: undefined });
  }
  const left = async () => (await disk.connect().storage.heads()).map(({ chat }) => chat);
  client();
  await tick();
  expect((await left()).includes("write-" + expired)).toBe(true);
  owner.life.abort();
  await tick();
  client();
  await tick();
  const kept = await left();
  expect(kept.includes("write-" + recent)).toBe(true);
  expect(kept.includes("write-" + expired)).toBe(false);
});

test("a newer revision takes the keys waiting in the editor into account before replacing it", async () => {
  const world = await model();
  const page = world.open(device());
  const original = await initial(world);
  const pen = page.docs.open(original);
  pen.connect({ settle: () => pen.change(original.value.text, "Letter first typed"), apply: () => false });
  await page.remote.write({ ...original, value: { ...original.value, session: "other", text: "Elsewhere" } });
  pen.receive(first(await world.live()));
  expect(pen.current().value.text).toBe("Letter first typed");
  await pen.save();
  expect((await world.live()).map(({ value }) => value.text).sort()).toEqual(["Elsewhere", "Letter first typed"]);
  page.close();
});
