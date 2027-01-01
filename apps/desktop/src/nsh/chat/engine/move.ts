// The package is immutable. Only whole new chats and projects are inserted.
import { type Bytes, fromBase64, randomBytes, toBase64, utf8 } from "../service/bytes";
import { idFrom } from "../service/keys";
import type { OldChats } from "./import-redpill";
import { type ChatRecord, type ChatStorage, MAX_CHATS, MAX_RECORD, RevisionConflict } from "./storage";
import { decode, decodeMessage, encode, headOf, type ImportHead, isChat, isProject, recordsOf, type Head, type StoredProject } from "./stored";
import { ChatError, type Conversation, type Project, type WholeProject } from "./types";

type Item = Conversation | WholeProject;
type Receipt = { source: string; digest: string; place: string };
type Reason = "deleted" | "binned" | "declined" | "differs" | "refused" | "unread";
export interface Moved {
  added: number;
  same: number;
  messages: number;
  projects: number;
  separate: string[];
  preserved: string[];
  leftOut: { title: string; why: Reason }[];
  folders: { name: string; why: "deleted" | "differs" | "refused" }[];
  whole: boolean;
  stopped?: ChatError;
}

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
async function ledger(storage: ChatStorage) {
  const heads = await storage.heads();
  if (heads.partial) throw new ChatError("network", "Incomplete list.");
  const slots = new Set([...heads.map(({ chat }) => chat), ...await storage.slots?.() ?? []]);
  const known = heads.find(({ data }) => {
    try { return decode<ImportHead>(data).kind === "moves"; } catch { return false; }
  });
  const id = known?.chat ?? await storage.idFor("RedPill moves");
  const receipts = known ? (await stored(storage, id)).filter((one) => one.id !== id).map(({ data }) => decode<Receipt>(data)) : [];
  const fresh = record(id, { kind: "moves", secret: toBase64(randomBytes(32)) });
  const key = async () => fromBase64(decode<{ secret: string }>((known ?? await first(storage, fresh)).data).secret);
  const noted = new Set(receipts.map(({ place }) => place));
  return { id, slots, heads, receipts, noted, key, existing: Boolean(known) };
}
type Ledger = Awaited<ReturnType<typeof ledger>>;

async function note(storage: ChatStorage, book: Ledger, key: Bytes, receipt: Receipt) {
  const id = await idFrom(key, "receipt " + receipt.place);
  const one = record(book.id, receipt, id);
  if ((await first(storage, one)).data !== one.data) throw new ChatError("conflict", "Different receipt.");
}

/** A Phala restore has a new id. Remember it before its last copy can disappear. */
export async function rememberRemoval(storage: ChatStorage, chat: Conversation) {
  const digest = chat.imported?.digest;
  if (!digest) return;
  const book = await ledger(storage);
  if (!book.noted.has(chat.id)) await note(storage, book, await book.key(), { place: chat.id, source: sourceOf(chat), digest });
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
  const chosen = Object.fromEntries(Object.entries(item.chosen).map(([parent, child]) => [parent && mapped(parent), mapped(child)]));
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
  return [...records, head].every(({ data }) => utf8(data).length + 41 <= MAX_RECORD)
    && [...blobs.values()].every((data) => utf8(data).length + 41 <= 10 * MAX_RECORD);
}

type Plan = { item: Item; place?: string; same?: boolean; separate?: boolean; ask?: boolean; erased?: boolean; skip?: Reason; copies: number };

/** Existing chats may have local edits. Check for missing records and unreadable blobs, respecting erasure. */
async function inspect(storage: ChatStorage, plan: Plan, here: Conversation | Project, exact: boolean) {
  const all = await stored(storage, here.id);
  const head = all.find((one) => one.id === here.id);
  if (!head) throw new ChatError("network", "Missing summary.");
  if ("messages" in here && "messages" in plan.item) {
    const messages = all.filter((one) => one.id !== here.id).map(({ data }) => decodeMessage(data));
    const erased = messages.some((m) => m.erased);
    if (here.binnedUntil || erased) plan.ask = true;
    if (!exact) return;
    if (here.binnedUntil) plan.skip = "binned";
    const ids = new Set(messages.map((message) => message.id));
    // New local replies do not have an imported sibling position. Older clients erase that position too.
    const kept = messages.filter((m) => m.order !== undefined || m.erased);
    let missing = kept.length < plan.item.messages.length || kept.some(({ parentId }) => parentId && !ids.has(parentId));
    for (const message of kept) for (const part of message.parts) {
      if (part.type === "image" && !await blob(storage, here.id, part.id)) missing = true;
    }
    if (missing) { plan.separate = true; return; }
    if (erased) plan.erased = true;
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
    if (head.waits) { plan.ask = true; if (exact) plan.skip = "deleted"; }
    else await inspect(storage, plan, here, exact);
  }
  for (const { source, digest, place } of book.receipts) {
    const plan = bySource.get(source);
    if (!plan || visible.has(place) || book.slots.has(place)) continue;
    if (digest === plan.item.imported?.digest) { if (!plan.same) plan.skip = "deleted"; }
    else if ("messages" in plan.item) plan.ask = true;
  }
  return { book, plans: [...bySource.values()] };
}

/** A retry only inserts absent records. A racing writer must have stored exactly the same content. */
async function save(storage: ChatStorage, book: Ledger, key: Bytes, plan: Plan, project?: string) {
  const { item, copies } = plan;
  const source = sourceOf(item);
  const digest = item.imported?.digest;
  if (!digest) throw new ChatError("invalidRequest", "Missing digest.");
  const place = await idFrom(key, JSON.stringify([source, digest, copies]));
  const ids = [place];
  const { count } = prepared(item, [], project);
  for (let index = 1; index < count; index++) ids.push(await idFrom(key, place + " " + index));
  const before = new Map((await stored(storage, place)).map((one) => [one.id, one]));
  const existing = before.get(place);
  // An interrupted summary retains its original import date even if retried days later.
  const prior = existing && "messages" in item ? decode<Head>(existing.data).imported : undefined;
  const sourceItem = prior && "messages" in item && item.imported ? { ...item, imported: { ...item.imported, at: prior.at } } : item;
  const { records, blobs, head } = prepared(sourceItem, ids, project);
  const matches = (saved: Map<string, ChatRecord>, published: boolean) =>
    saved.size === records.length && records.every((one) => saved.get(one.id)?.data === (published && one.id === place ? head : one).data);
  if (existing && existing.revision >= head.revision) {
    if (existing.data !== head.data || (records.length && !matches(before, true))) return;
    for (const [id, data] of blobs) if (await blob(storage, place, id) !== data) return;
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
    if (read.get(place)?.revision === 2) return matches(read, true) ? place : undefined;
    if (!matches(read, false)) return;
  }
  if (!book.noted.has(place)) await note(storage, book, key, { source, digest, place });
  await first(storage, head);
  if ((await stored(storage, place)).find((one) => one.id === place)?.data === head.data) return place;
}

/** The service charges at least 4 KiB per record or blob, plus 61 bytes per wrapped key.
 * A checking summary is replaced in place. Credit records and blobs left by an interrupted attempt. */
async function checkSpace(storage: ChatStorage, book: Ledger, fresh: Plan[]) {
  const room = await storage.capacity?.();
  const cost = (data: string) => Math.max(4096, utf8(data).length + 41);
  let slots = book.slots.size + (room?.deleted ?? 0) + Number(!book.existing);
  let bytes = book.existing ? 0 : 61 + 4096;
  const key = book.existing ? await book.key() : undefined;
  for (const { item, copies } of fresh) {
    if (!fits(item)) throw new ChatError("tooLarge", "Record too large.");
    const source = sourceOf(item);
    const digest = item.imported?.digest;
    const place = key ? await idFrom(key, JSON.stringify([source, digest, copies])) : "0".repeat(36);
    const pending = book.slots.has(place);
    if (!pending) { slots++; bytes += 61; }
    const receipt = encode({ source, digest, place });
    if (utf8(receipt).length + 41 > MAX_RECORD) throw new ChatError("tooLarge", "Receipt too large.");
    if (!room) continue;
    if (!book.noted.has(place)) bytes += cost(receipt);
    const { head, records, blobs, count } = prepared(item, [], "messages" in item && item.project ? place : undefined);
    for (const one of records.length ? records : [head]) bytes += cost(one.data);
    for (const data of blobs.values()) bytes += cost(data);
    if (pending && key) {
      const ids = [place];
      for (let n = 1; n < count; n++) ids.push(await idFrom(key, place + " " + n));
      for (const one of await stored(storage, place)) bytes -= cost(one.data);
      for (const id of prepared(item, ids).blobs.keys()) {
        const data = await blob(storage, place, id);
        if (data !== undefined) bytes -= cost(data);
      }
    }
  }
  if (slots > MAX_CHATS || (room && bytes > room.bytes)) throw new ChatError("storageFull", "There are too many chats or files.");
}

export async function move(storage: ChatStorage, old: OldChats, allowed: ReadonlySet<string>, stop: AbortSignal, progress: (done: number) => void) {
  const { plans, book } = await preview(storage, old);
  const moved: Moved = { added: 0, same: 0, messages: 0, projects: 0, separate: [], preserved: [], leftOut: [], folders: [], whole: false };
  const fresh = plans.filter(({ item, same, skip, ask }) => !same && !skip && (!ask || allowed.has(item.id)));
  if (fresh.length) await checkSpace(storage, book, fresh);
  const folders = new Map<string, string>();
  let done = 0;
  let key: Bytes | undefined;
  for (const plan of plans) {
    if (stop.aborted) return moved;
    const { item, same } = plan;
    let why = plan.skip;
    if (!same && !why && plan.ask && !allowed.has(item.id)) why = "declined";
    try {
      if (!same && !why) {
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
      else if (same) {
        moved.same++;
        if (plan.erased) moved.preserved.push(item.title);
      }
      else { moved.added++; moved.messages += item.messages.length; }
      progress(++done);
    } else if (plan.place && !why) {
      folders.set(item.id, plan.place);
      if (!same) moved.projects++;
    } else moved.folders.push({ name: item.name, why: why === "deleted" || why === "differs" ? why : "refused" });
    if (plan.separate && !same && !why) moved.separate.push("messages" in item ? item.title : item.name);
  }
  moved.whole = !stop.aborted;
  return moved;
}
