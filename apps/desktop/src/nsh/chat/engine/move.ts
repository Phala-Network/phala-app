// The package is immutable. Only whole new chats and projects are inserted.
import { type Bytes, fromBase64, randomBytes, toBase64, utf8 } from "../service/bytes";
import { idFrom } from "../service/keys";
import type { OldChats } from "./import-redpill";
import { type ChatRecord, type ChatStorage, MAX_CHATS, MAX_RECORD, RevisionConflict } from "./storage";
import { decode, decodeMessage, encode, headOf, type ImportHead, isChat, isProject, recordsOf, type Head, type StoredProject } from "./stored";
import { ChatError, type Conversation, type Project, type WholeProject } from "./types";

type Item = Conversation | WholeProject;
type Receipt = { source: string; digest: string; place: string; messages?: number };
type Reason = "deleted" | "binned" | "declined" | "differs" | "refused" | "unread";
export interface Moved {
  added: number;
  same: number;
  messages: number;
  projects: number;
  separate: string[];
  preserved: string[];
  leftOut: { title: string; why: Reason }[];
  folders: { name: string; why: "deleted" | "declined" | "differs" | "refused" }[];
  abandoned?: boolean;
  whole: boolean;
  stopped?: ChatError;
}

export const choiceOf = (item: Item) => ("messages" in item ? "chat:" : "folder:") + item.id;
const sourceOf = (item: Conversation | Project) => JSON.stringify(["messages" in item ? "chat" : "folder", item.imported?.account, item.imported?.id]);
const record = (chat: string, value: unknown, id = chat, revision = 1): ChatRecord => ({ chat, id, revision, data: encode(value) });
const stored = (storage: ChatStorage, id: string) => storage.stored ? storage.stored(id) : storage.records([id]);
const blob = (storage: ChatStorage, chat: string, id: string) => (storage.storedBlob ?? storage.readBlob)(chat, id);
async function first(storage: ChatStorage, one: ChatRecord) {
  try {
    await storage.write(one);
    return one;
  } catch (error) {
    if (error instanceof RevisionConflict) return error.current;
    throw error;
  }
}

/** The secret survives key rotation. Separate receipts let concurrent devices insert independently. */
async function ledger(storage: ChatStorage, removing = false) {
  const heads = await storage.heads();
  if (heads.partial) throw new ChatError("network", "Incomplete list.");
  const slots = new Set(removing ? [] : [...heads.map(({ chat }) => chat), ...await storage.slots?.() ?? []]);
  const known = heads.find(({ data }) => {
    try { return decode<ImportHead>(data).kind === "moves"; } catch { return false; }
  });
  const id = known?.chat ?? await storage.idFor("RedPill moves");
  const receipts = known && !removing ? (await stored(storage, id)).filter((one) => one.id !== id).map(({ data }) => decode<Receipt>(data)) : [];
  const fresh = record(id, { kind: "moves", secret: toBase64(randomBytes(32)) });
  const key = async () => fromBase64(decode<{ secret: string }>((known ?? await first(storage, fresh)).data).secret);
  const noted = new Map(receipts.map((one) => [one.place, one]));
  return { id, slots, heads, receipts, noted, key, existing: Boolean(known) };
}
type Ledger = Awaited<ReturnType<typeof ledger>>;

async function note(storage: ChatStorage, book: Ledger, key: Bytes, receipt: Receipt) {
  const id = await idFrom(key, "receipt " + receipt.place);
  const one = record(book.id, receipt, id);
  const actual = decode<Receipt>((await first(storage, one)).data);
  if (actual.place !== receipt.place || actual.digest !== receipt.digest || actual.source !== receipt.source) throw new ChatError("conflict", "Different receipt.");
}

/** A Phala restore has a new id. Remember it before its last copy can disappear. */
export async function rememberRemoval(storage: ChatStorage, chat: Conversation) {
  const digest = chat.imported?.digest;
  if (!digest) return;
  try {
    const book = await ledger(storage, true);
    const key = await book.key();
    const id = await idFrom(key, "receipt " + chat.id);
    if (!await storage.record(book.id, id)) await note(storage, book, key, { place: chat.id, source: sourceOf(chat), digest });
  } catch (error) {
    // A full vault must still let the user delete a restored chat to free space.
    if (!(error instanceof ChatError && error.kind === "storageFull")) throw error;
  }
}

/** Same encoding for preflight and writing. UUIDs have fixed width. */
function prepared(item: Item, ids: readonly string[], project?: string) {
  let index = 0;
  const next = () => ids[index++] ?? String(index).padStart(36, "0");
  const chat = next();
  const blobs = new Map<string, string>();
  if (!("messages" in item)) {
    const { id, files, ...about } = item;
    const named = files.map(({ text, ...file }) => {
      const id = next();
      blobs.set(id, text);
      return { ...file, id };
    });
    return { chat, blobs, records: [], head: record(chat, { ...about, files: named, kind: "project" } satisfies StoredProject), count: index };
  }
  const places = new Map(item.messages.map(({ id }) => [id, next()]));
  const mapped = (id: string) => {
    const place = places.get(id);
    if (!place) throw new ChatError("invalidRequest", "Missing message.");
    return place;
  };
  const chosen = Object.fromEntries(Object.entries(item.chosen).map(([parent, child]) => [parent && mapped(parent), child && mapped(child)]));
  const messages = item.messages.map((message) => {
    const id = mapped(message.id);
    const parts = message.parts.map((part) => {
      if (part.type !== "image" && part.type !== "file") return part;
      const id = next();
      if (part.type === "image") blobs.set(id, part.dataUrl);
      return { ...part, id };
    });
    const base = { id, parentId: message.parentId && mapped(message.parentId), parts };
    return message.role === "user" ? { ...message, ...base } : { ...message, ...base, run: { ...message.run, id } };
  });
  const summary = headOf({ ...item, project, chosen });
  const records = recordsOf({ ...summary, messages, id: chat });
  const head = records.pop();
  if (!head) throw new ChatError("invalidRequest", "Missing summary.");
  // Even a second device cannot list the summary until it was checked with the body.
  records.push(record(chat, { ...summary, kind: "checking" }));
  return { chat, blobs, records, head: { ...head, revision: 2 }, count: index };
}

export function fits(item: Item) {
  const { blobs, records, head } = prepared(item, [], "messages" in item && item.project ? "0".repeat(36) : undefined);
  // services/chat/src/crypto.rs OVERHEAD = version + nonce + authenticator.
  return utf8(encode(receiptOf(item, head.id))).length + 41 <= MAX_RECORD
    && [...records, head].every(({ data }) => utf8(data).length + 41 <= MAX_RECORD)
    && [...blobs.values()].every((data) => utf8(data).length + 41 <= 10 * MAX_RECORD);
}

type Plan = { item: Item; place?: string; same?: boolean; separate?: boolean; ask?: boolean; erased?: boolean; skip?: Reason; copies: number; abandoned?: boolean };

/** Existing chats may have local edits. Check for missing records and unreadable blobs, respecting erasure. */
async function inspect(storage: ChatStorage, plan: Plan, here: Conversation | Project, exact: boolean, original?: number) {
  const all = await stored(storage, here.id);
  const head = all.find((one) => one.id === here.id);
  if (!head) throw new ChatError("network", "Missing summary.");
  if ("messages" in here && "messages" in plan.item) {
    const messages = all.filter((one) => one.id !== here.id).map(({ data }) => decodeMessage(data));
    const erased = messages.some((m) => m.erased);
    if (here.binnedUntil || erased) plan.ask = true;
    if (!exact) return;
    if (here.binnedUntil) {
      if (!plan.same) plan.skip = "binned";
      return;
    }
    const ids = new Set(messages.map((message) => message.id));
    // New local replies do not have an imported sibling position. Older clients erase that position too.
    const kept = messages.filter((m) => m.order !== undefined || m.erased);
    let missing = kept.length < (original ?? plan.item.messages.length) || kept.some(({ parentId }) => parentId && !ids.has(parentId));
    for (const message of kept) for (const part of message.parts) {
      if (part.type === "image" && !await blob(storage, here.id, part.id)) missing = true;
    }
    if (missing) { plan.separate = true; return; }
    if (erased) plan.erased = true;
    plan.skip = undefined;
  } else if (!("messages" in here) && !("messages" in plan.item)) {
    if (!exact) return;
    if (head.revision === 1 && here.files.length !== plan.item.files.length) plan.skip = "differs";
    for (const [index, file] of here.files.entries()) {
      const data = await blob(storage, here.id, file.id);
      if (data === undefined || (head.revision === 1 && data !== plan.item.files[index]?.text)) plan.skip = "differs";
    }
  }
  plan.place = here.id;
  plan.same = true;
}

export async function preview(storage: ChatStorage, old: OldChats) {
  const book = await ledger(storage);
  const bySource = new Map<string, Plan>();
  for (const item of [...old.projects, ...old.chats]) bySource.set(sourceOf(item), { item, copies: 0 });
  const visible = new Set<string>();
  for (const head of book.heads) {
    let value: Head | StoredProject | ImportHead;
    try { value = decode(head.data); } catch { continue; }
    if ((!isChat(value) && !isProject(value)) || value.imported?.from !== "RedPill") continue;
    const here = isProject(value) ? { ...value, id: head.chat } : { ...value, id: head.chat, binnedUntil: head.binnedUntil, messages: [] };
    const plan = bySource.get(sourceOf(here));
    if (!plan) continue;
    visible.add(here.id);
    const exact = value.imported.digest === plan.item.imported?.digest;
    if (exact) plan.copies++;
    else plan.separate = true;
    if (head.waits) { plan.ask = true; if (exact && !plan.same) plan.skip = "deleted"; }
    else await inspect(storage, plan, here, exact, book.noted.get(here.id)?.messages);
  }
  for (const { source, digest, place } of book.receipts) {
    const plan = bySource.get(source);
    if (!plan || visible.has(place) || book.slots.has(place)) continue;
    if (digest === plan.item.imported?.digest) { if (!plan.same) plan.skip = "deleted"; }
    else plan.ask = true;
  }
  return { book, plans: [...bySource.values()] };
}

// A racing device may have read the file at a different time. Only that timestamp can differ.
function matches(one: ChatRecord, saved?: ChatRecord) {
  if (!saved) return false;
  if (one.data === saved.data) return true;
  if (one.id !== one.chat) return false;
  const expected = decode<Head>(one.data);
  const actual = decode<Head>(saved.data);
  if (!actual.imported || !expected.imported) return false;
  actual.imported.at = expected.imported.at;
  return encode(actual) === one.data;
}

async function atPlace(item: Item, key: Bytes, place: string, project?: string) {
  const ids = [place];
  const { count } = prepared(item, [], project);
  for (let index = 1; index < count; index++) ids.push(await idFrom(key, place + " " + index));
  return prepared(item, ids, project);
}

const placeOf = (key: Bytes, { item, copies }: Plan) => idFrom(key, JSON.stringify([sourceOf(item), item.imported?.digest, copies]));
const receiptOf = (item: Item, place: string): Receipt => {
  const digest = item.imported?.digest;
  if (!digest) throw new ChatError("invalidRequest", "Missing digest.");
  return { source: sourceOf(item), digest, place, messages: "messages" in item ? item.messages.length : undefined };
};

/** A retry only inserts absent records. Check a racing writer's result before publication too. */
async function save(storage: ChatStorage, book: Ledger, key: Bytes, plan: Plan, project?: string) {
  const place = await placeOf(key, plan);
  const { records, blobs, head } = await atPlace(plan.item, key, place, project);
  const before = new Map((await stored(storage, place)).map((one) => [one.id, one]));
  const existing = before.get(place);
  const complete = (saved: Map<string, ChatRecord>, published: boolean) =>
    saved.size === records.length && records.every((one) => matches(published && one.id === place ? head : one, saved.get(one.id)));
  if (existing && existing.revision >= head.revision) {
    if (!matches(head, existing) || (records.length && !complete(before, true))) return;
    for (const [id, data] of blobs) if (await blob(storage, place, id) !== data) return;
    plan.same = true;
    return place;
  }
  if (!records.length && !blobs.size) await storage.reserve?.(place);
  for (const [id, data] of blobs) {
    if (await blob(storage, place, id) === undefined) await storage.writeBlob(place, id, data);
    if (await blob(storage, place, id) !== data) return;
  }
  for (const one of records) if (!before.has(one.id)) await first(storage, one);
  if (records.length) {
    const read = new Map((await stored(storage, place)).map((one) => [one.id, one]));
    if (read.get(place)?.revision === 2) return complete(read, true) ? place : undefined;
    if (!complete(read, false)) return;
  }
  if (!book.noted.has(place)) await note(storage, book, key, receiptOf(plan.item, place));
  await first(storage, head);
  if (matches(head, (await stored(storage, place)).find((one) => one.id === place))) return place;
}

const cost = (data: string) => Math.max(4096, utf8(data).length + 41);

/** Only credit a hidden upload we can finish. Another language, renderer or destination may need fresh ids. */
async function credit(storage: ChatStorage, item: Item, key: Bytes, place: string, project?: string) {
  const saved = await stored(storage, place);
  // A second device can publish after preview. Keep its id so save() verifies the winner.
  const revision = "messages" in item ? 2 : 1;
  if (saved.some((one) => one.id === place && one.revision >= revision)) return 0;
  const { records, blobs } = await atPlace(item, key, place, project);
  const expected = new Map(records.map((one) => [one.id, one]));
  let bytes = 0;
  for (const one of saved) {
    const wanted = expected.get(one.id);
    if (!wanted || !matches(wanted, one)) return;
    bytes += cost(one.data);
  }
  for (const [id, data] of blobs) {
    const saved = await blob(storage, place, id);
    if (saved === undefined) continue;
    if (data !== saved) return;
    bytes += cost(data);
  }
  return bytes;
}

/** Charge at least 4 KiB per record or blob, plus 61 bytes per wrapped key. */
async function checkSpace(storage: ChatStorage, book: Ledger, fresh: Plan[], folders: Map<string, string>) {
  const room = await storage.capacity?.();
  let slots = book.slots.size + (room?.deleted ?? 0) + Number(!book.existing);
  let bytes = book.existing ? 0 : 61 + 4096;
  const key = book.existing ? await book.key() : undefined;
  for (const plan of fresh) {
    const { item } = plan;
    if (!fits(item)) throw new ChatError("tooLarge", "Record too large.");
    const project = "messages" in item && item.project ? folders.get(item.project) : undefined;
    let place = key ? await placeOf(key, plan) : "0".repeat(36);
    while (key && book.slots.has(place)) {
      const paid = await credit(storage, item, key, place, project);
      if (paid !== undefined) { bytes -= paid; break; }
      plan.abandoned = true;
      plan.copies++;
      place = await placeOf(key, plan);
    }
    if (!("messages" in item)) folders.set(item.id, place);
    if (!book.slots.has(place)) { slots++; bytes += 61; }
    if (!room) continue;
    if (!book.noted.has(place)) bytes += cost(encode(receiptOf(item, place)));
    const { head, records, blobs } = prepared(item, [], project);
    for (const one of records.length ? records : [head]) bytes += cost(one.data);
    for (const data of blobs.values()) bytes += cost(data);
  }
  if (slots > MAX_CHATS || (room && bytes > room.bytes)) throw new ChatError("storageFull", "There are too many chats or files.");
}

export async function move(storage: ChatStorage, old: OldChats, allowed: ReadonlySet<string>, stop: AbortSignal, progress: (done: number) => void) {
  const { plans, book } = await preview(storage, old);
  const moved: Moved = { added: 0, same: 0, messages: 0, projects: 0, separate: [], preserved: [], leftOut: [], folders: [], whole: false };
  const fresh = plans.filter(({ item, same, skip, ask }) => !same && !skip && (!ask || allowed.has(choiceOf(item))));
  if (fresh.length) {
    const projects = new Map<string, string>();
    for (const { item, place, skip } of plans) if (!("messages" in item) && place && !skip) projects.set(item.id, place);
    await checkSpace(storage, book, fresh, projects);
  }
  const folders = new Map<string, string>();
  let done = 0;
  let key: Bytes | undefined;
  for (const plan of plans) {
    if (stop.aborted) return moved;
    const { item } = plan;
    if (plan.abandoned) moved.abandoned = true;
    let why = plan.skip;
    if (!plan.same && !why && plan.ask && !allowed.has(choiceOf(item))) why = "declined";
    try {
      if (!plan.same && !why) {
        key ??= await book.key();
        plan.place = await save(storage, book, key, plan, "messages" in item && item.project ? folders.get(item.project) : undefined);
        if (!plan.place) why = "differs";
      }
    } catch (error) {
      if (!(error instanceof ChatError)) why = "unread";
      else if (["invalidRequest", "tooLarge"].includes(error.kind)) why = "refused";
      else return { ...moved, stopped: error };
    }
    if ("messages" in item) {
      if (why) moved.leftOut.push({ title: item.title, why });
      else if (plan.same) {
        moved.same++;
        if (plan.erased) moved.preserved.push(item.title);
      }
      else { moved.added++; moved.messages += item.messages.length; }
      progress(++done);
    } else if (plan.place && !why) {
      folders.set(item.id, plan.place);
      if (!plan.same) moved.projects++;
    } else moved.folders.push({ name: item.name, why: why === "deleted" || why === "declined" || why === "differs" ? why : "refused" });
    if (plan.separate && !plan.same && !why) moved.separate.push("messages" in item ? item.title : item.name);
  }
  moved.whole = !stop.aborted;
  return moved;
}
