// The chats of the old RedPill Chat, from the package that its "Move my chats" saves. The package has
// the rows as the old server kept them, so all that is known of their form is here. They are those of
// Open WebUI, which the old app was made from; nothing of its code is used.
import { DocumentError, fit, sizeOf } from "../documents/document";
import type { Zip } from "../documents/zip";
import type { ShrinkPicture } from "../attachments";
import { withoutMetadata } from "../image-metadata";
import { fromBase64, toBase64, toHex, utf8 } from "../service/bytes";
import { MAX_MEMORY } from "./memory";
import { cleanTitle } from "./reply";
import { fits } from "./move";
import { reveal, textOf } from "./tree";
import { type Conversation, MAX_INSTRUCTIONS, type Memory, type Message, type MessagePart, type Source, type ToolPart, type WholeProject } from "./types";

type Row = Record<string, unknown>;

/** What of the old chats has no place here, or cannot be read. */
export const LOSSES = [
  "pictures", "smaller", "originals", "files", "cut", "passages", "results", "tags", "prompts", "parameters", "ratings", "details", "system",
  "links", "sealed", "shown", "parent", "largeFolder", "unfiled", "folders", "instructions", "memories", "notes", "knowledge", "saved",
] as const;
export type Loss = typeof LOSSES[number];
export type Losses = Partial<Record<Loss, number>>;

/** Why a chat of the account does not come along. `elsewhere`: it is in another part of the package. */
export type Unread = "locked" | "failed" | "damaged" | "tooLarge" | "elsewhere";

export interface OldChats {
  source: "RedPill";
  account: { id: string; email?: string };
  chats: Conversation[];
  /** Missing or damaged entries. Unverified bytes are never displayed. */
  damaged: string[];
  oversized: string[];
  unread: readonly { id: string; title?: string; why: Unread }[];
  projects: WholeProject[];
  instructions: string;
  memories: Memory[];
  /** What stays behind of each chat and folder. */
  lost: readonly { title: string; losses: Losses }[];
  /** The same of what belongs to none. */
  losses: Losses;
}

export interface OldOptions {
  now: number;
  budget?: number;
  /** Stands in the text where a file was. */
  missing: (name: string | undefined) => string;
  /** Stands for the question before a reply of which nothing is left. */
  lostBefore: string;
  shrink?: ShrinkPicture;
}

const isRow = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value);
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.filter(isRow) : [];
const row = (value: unknown): Row => isRow(value) ? value : {};
const words = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value : undefined;
/** The old app counts seconds, and milliseconds in some places. */
const timeOf = (value: unknown): number | undefined => {
  const time = Number(value);
  return time > 0 && time < 8.64e15 ? Math.round(time < 1e11 ? time * 1000 : time) : undefined;
};
const hashOf = async (bytes: Uint8Array) => toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>)));
/** Versioned source data only. Sorting object keys leaves arrays (including sibling order) intact. */
const canonical = (data: unknown) => JSON.stringify(data, (_, value: unknown) =>
  isRow(value) ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]])) : value);
const digestOf = async (data: unknown) => "1:" + await hashOf(utf8(canonical(data)));

export const MANIFEST = "redpill-chats.json";
const VERSION = 1;
const MiB = 1024 * 1024;
/** Of a picture's or a document's text in a blob, which takes 10 MiB with its seal. */
const MAX_BLOB = 10 * MiB - 1024;
const SMALL = 2048;
/** What the documents of one message may take in its record of 1 MiB. */
const DOCUMENTS = 600 * 1024;
/** What one entry may be, unpacked, and all of them: each is held whole while it is read. */
const MAX_ENTRY = 64 * MiB;
const DEPTH = 512;

/** The file is not what its manifest says, or is too large. Nothing of it is used. */
export class PackageError extends Error {
  constructor(readonly trouble: "damaged" | "tooLarge") {
    super(`The package is ${trouble}.`);
  }
}
function isSound(it: unknown): asserts it {
  if (!it) throw new PackageError("damaged");
}

const jsonOf = (bytes: Uint8Array): unknown => {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new PackageError("damaged");
  }
};

interface Manifest {
  account: OldChats["account"];
  part: number;
  chats: readonly { id: string; part?: number; failed: boolean }[];
  entries: ReadonlyMap<string, { size: number; sha256: string }>;
}

/** Throws unless it accounts for every chat and every entry. */
function manifestOf({ account, part = 1, parts = 1, chats, entries }: Row, names: readonly string[]): Manifest {
  const id = words(row(account).id);
  const isPart = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 1 && Number(value) <= Number(parts);
  isSound(id && Number.isSafeInteger(parts) && isPart(part) && Array.isArray(chats) && isRow(entries));
  const listed = chats.map((chat: unknown) => {
    isSound(isRow(chat) && words(chat.id) && (chat.failed === true ? chat.part === undefined : (chat.failed === undefined || chat.failed === false) && isPart(chat.part)));
    return { id: chat.id as string, part: chat.part as number | undefined, failed: chat.failed === true };
  });
  isSound(new Set(listed.map((chat) => chat.id)).size === listed.length);
  const expected = new Set(listed.filter((chat) => !chat.failed && chat.part === part).map(({ id }) => "chats/" + id + ".json"));
  const sums = new Map(Object.entries(entries).map(([path, sum]) => {
    isSound(path !== MANIFEST && (!path.startsWith("chats/") || expected.has(path)) && isRow(sum) && Number.isSafeInteger(sum.size)
      && Number(sum.size) >= 0 && typeof sum.sha256 === "string" && /^[0-9a-f]{64}$/.test(sum.sha256));
    return [path, { size: Number(sum.size), sha256: sum.sha256 }];
  }));
  isSound(names.every((path) => path === MANIFEST || sums.has(path)));
  return { account: { id, email: words(row(account).email) }, part, chats: listed, entries: sums };
}

/** Read each entry once. Saving uses the exact same bounded, checked objects as preview. */
export async function readOldPackage(zip: Zip, options: OldOptions): Promise<OldChats | "newer" | undefined> {
  const about = await zip.read(MANIFEST, MAX_ENTRY).catch((error) => {
    throw new PackageError(error instanceof DocumentError && error.trouble === "unpacked" ? "tooLarge" : "damaged");
  });
  if (!about) return undefined;
  const told = row(jsonOf(about));
  if (told.format !== "redpill-chats") return undefined;
  if (told.version !== VERSION) return Number(told.version) > VERSION ? "newer" : undefined;
  isSound(!zip.duplicate);
  const { account, part, chats: listed, entries } = manifestOf(told, zip.names);
  let room = (options.budget ?? 512 * MiB) - about.length;
  const charge = (size: number) => {
    if (size > room) throw new PackageError("tooLarge");
    room -= size;
  };
  const oversized = new Set<string>();
  const damaged: string[] = [];
  const data = new Map<string, unknown>();
  const owners = new Set<string>();
  const blobs = new Map<string, Uint8Array>();
  // Read small chat descriptions before large attachments can use up the unpack budget.
  const priority = (path: string) => path.startsWith("chats/") ? 0 : path.startsWith("files/") ? 2 : 1;
  for (const [path, sum] of [...entries].sort(([a, x], [b, y]) => priority(a) - priority(b) || x.size - y.size)) {
    if (sum.size > MAX_ENTRY || sum.size > room) { oversized.add(path); continue; }
    try {
      const bytes = await zip.read(path, Math.max(1, sum.size));
      isSound(bytes && bytes.length === sum.size && await hashOf(bytes) === sum.sha256);
      charge(bytes.length);
      if (path.startsWith("files/")) blobs.set(path.slice(6), bytes);
      else if (path.endsWith(".json")) {
        const value = jsonOf(bytes);
        data.set(path, value);
        // The server's internal user id differs from the sign-in id in the manifest.
        const owner = path.startsWith("chats/") && words(row(row(value).row).user_id);
        if (owner) owners.add(owner);
      }
    } catch (error) {
      if (error instanceof DocumentError && error.trouble === "unpacked") oversized.add(path);
      else damaged.push(path);
    }
  }
  isSound(owners.size <= 1);
  const list = (path: string) => {
    const value = data.get(path);
    if (data.has(path) && (!Array.isArray(value) || !value.every(isRow))) { damaged.push(path); return []; }
    return rows(value);
  };
  const byId = (path: string) => {
    const items = list(path);
    const found = new Map(items.map((one) => [String(one.id), one]));
    if (!items.every(({ id }) => words(id)) || found.size !== items.length) {
      damaged.push(path);
      found.clear();
    }
    return found;
  };
  const files = byId("files.json");
  const folders = byId("folders.json");
  const badFiles = new Set(damaged);
  const affected = new Map<string, Set<string>>();
  if (data.has("settings.json") && !isRow(data.get("settings.json"))) damaged.push("settings.json");
  const settings = row(data.get("settings.json"));
  const losses: Losses = {};
  const lost: OldChats["lost"][number][] = [];
  const prompt = (words(row(settings.ui).system) ?? words(settings.system) ?? "").trim();
  if (prompt.length > MAX_INSTRUCTIONS) countIn(losses)("instructions");

  /** The messages that were rated, by their chat. A rating is a row of its own, and may be noted with the message too. */
  const rated = new Map<string, Set<string>>();
  for (const { meta, id } of list("feedback.json")) {
    const chat = String(row(meta).chat_id ?? "");
    rated.set(chat, (rated.get(chat) ?? new Set()).add(String(row(meta).message_id ?? id)));
  }
  // Include every original referenced file, even where conversion failed or was lossy.
  const nameFiles = ({ used }: Context, title: string) => {
    for (const id of used.keys()) {
      const path = "files/" + id;
      if (badFiles.has(path) || oversized.has(path)) affected.set(path, (affected.get(path) ?? new Set()).add(title));
    }
  };
  const context = (own: Losses): Context => {
    const used = new Map<string, unknown>();
    return { ...options, files, folders, rated, prompt, account: account.id, lose: countIn(own), used,
      charge, file(id) {
        const bytes = blobs.get(id);
        const meta = files.get(id);
        used.set(id, [meta, bytes && entries.get("files/" + id)?.sha256]);
        return bytes;
      },
    };
  };
  const chats: Conversation[] = [];
  const unread: { id: string; title?: string; why: Unread }[] = [];
  for (const { id, failed, part: there } of listed) {
    if (failed || there !== part) {
      unread.push({ id, why: failed ? "failed" : "elsewhere" });
      continue;
    }
    const own: Losses = {};
    const source = data.get("chats/" + id + ".json");
    if (!entries.has("chats/" + id + ".json")) damaged.push("chats/" + id + ".json");
    const before = room;
    const ctx = context(own);
    const chat = await chatOf(id, source, ctx).catch((error): NotRead => {
      if (!(error instanceof PackageError) && !(error instanceof RangeError)) throw error;
      return { why: "tooLarge", title: titleOf(source)?.slice(0, 200) };
    });
    nameFiles(ctx, chat.title ?? id);
    rated.delete(id);
    if ("why" in chat) {
      room = before;
      unread.push({ id, ...chat, why: oversized.has("chats/" + id + ".json") ? "tooLarge" : chat.why });
    }
    else {
      chats.push(chat);
      if (Object.keys(own).length) lost.push({ title: chat.title, losses: own });
    }
  }
  // Those of chats that are not here.
  countIn(losses)("ratings", [...rated.values()].reduce((sum, { size }) => sum + size, 0));

  const memories = list("memories.json").flatMap(({ id, content, created_at }): Memory[] => {
    const text = words(content)?.trim();
    if (!text) { countIn(losses)("memories"); return []; }
    if (text.length <= MAX_MEMORY) return [{ id: String(id), text, createdAt: timeOf(created_at) ?? options.now }];
    countIn(losses)("memories");
    return [];
  });
  countIn(losses)("notes", (list("notes.json")).length);
  countIn(losses)("knowledge", (list("knowledge.json")).length);
  countIn(losses)("saved", (list("prompts.json")).length);
  const projects: WholeProject[] = [];
  const unavailable = new Set<string>();
  for (const id of folders.keys()) {
    const own: Losses = {};
    const before = room;
    const ctx = context(own);
    const title = words(folders.get(id)?.name) ?? "folders.json/" + id;
    const project = await projectOf(id, ctx).catch((error) => {
      if (error instanceof Damaged) { damaged.push(title); return null; }
      if (!(error instanceof PackageError) && !(error instanceof RangeError)) throw error;
    });
    nameFiles(ctx, title);
    if (!project || !fits(project.instructions.length > MAX_INSTRUCTIONS ? { ...project, instructions: "" } : project)) {
      room = before;
      if (project !== null) lost.push({ title, losses: { largeFolder: 1 } });
      unavailable.add(id);
      continue;
    }
    projects.push(project);
    if (Object.keys(own).length) lost.push({ title: project.name, losses: own });
  }
  for (const chat of chats) if (chat.project && unavailable.has(chat.project)) {
    chat.project = undefined;
    lost.push({ title: chat.title, losses: { unfiled: 1 } });
  }
  const named = (path: string) => affected.has(path) ? [path, ...affected.get(path) ?? []].join(" · ") : path;
  return { source: "RedPill", account, chats, unread, losses, damaged: damaged.map(named), oversized: [...oversized].map(named), lost, memories, projects, instructions: prompt.length <= MAX_INSTRUCTIONS ? prompt : "" };
}

type NotRead = { title?: string; why: Unread };
type Lose = (loss: Loss, count?: number) => void;
const countIn = (losses: Losses): Lose => (loss, count = 1) => { if (count) losses[loss] = (losses[loss] ?? 0) + count; };

interface Context extends OldOptions {
  lose: Lose;
  files: ReadonlyMap<string, Row>;
  folders: ReadonlyMap<string, Row>;
  rated: ReadonlyMap<string, ReadonlySet<string>>;
  /** What the user told every reply. */
  prompt: string;
  account: string;
  charge: (size: number) => void;
  file: (id: string) => Uint8Array | undefined;
  used: Map<string, unknown>;
}

/** A folder in a folder is a project by both names. */
async function projectOf(id: string, context: Context): Promise<WholeProject> {
  const { folders, files, account, lose } = context;
  const folder = folders.get(id);
  check(folder);
  const names: string[] = [];
  const seen = new Set<string>();
  for (let at: string | undefined = id; at && folders.has(at);) {
    const current = folders.get(at);
    check(current);
    if (seen.size >= DEPTH) throw new PackageError("tooLarge");
    check(!seen.has(at));
    seen.add(at);
    names.unshift((words(current.name) ?? "").slice(0, 200));
    at = words(current.parent_id);
  }
  if (words(row(folder.meta).background_image_url) || words(row(folder.meta).icon)) lose("folders");
  const instructions = (words(row(folder.data).system_prompt) ?? "").trim();
  if (instructions.length > MAX_INSTRUCTIONS) lose("instructions");
  const items = row(folder.data).files;
  check(validList(items));
  for (const item of rows(items)) context.file(documentOf(item, files).id);
  const digest = await digestOf([row(folder.data).system_prompt, items, [...context.used]]);
  return {
    id, name: names.filter(Boolean).join(" / ").slice(0, 200) || "RedPill", instructions, createdAt: timeOf(folder.created_at) ?? 0,
    imported: { from: "RedPill", account, id, digest },
    files: rows(items).flatMap((item) => {
      const { id: file, name, mediaType, size, text } = documentOf(item, files);
      const textSize = text === undefined ? 0 : utf8(text).length;
      if (!text || textSize > MAX_BLOB) {
        lose("files");
        return [];
      }
      context.charge(textSize);
      if (mediaType !== "text/plain") lose("originals");
      return [{ id: file, name, mediaType, size, text, textSize }];
    }),
  };
}

/** What is known of a document: with the chat, or in the list of files. */
function documentOf(item: Row, files: ReadonlyMap<string, Row>) {
  const inside = row(item.file);
  const id = words(item.id) ?? words(inside.id) ?? "";
  const kept = files.get(id) ?? {};
  const meta = { ...row(inside.meta), ...row(kept.meta) };
  const name = words(item.name) ?? words(meta.name) ?? words(kept.filename) ?? words(inside.filename) ?? "file";
  const text = words(row(inside.data).content) ?? words(item.content) ?? words(kept.text) ?? words(rows(item.docs).map((doc) => words(doc.content) ?? "").join("\n\n"));
  return { id, name, text, mediaType: words(meta.content_type) ?? words(item.mimeType) ?? "text/plain", size: Number(meta.size ?? item.size) || (text ? utf8(text).length : 0) };
}

// --- One chat ---

/** A message of the old history with the id it is stored under there. */
type Old = Row & { id: string };
interface Copy { messages: Map<string, Old>; current?: string; line: boolean }
const contentOf = ({ content }: Row): string => typeof content === "string" ? content : rows(content).flatMap((part) => words(part.text) ?? []).join("\n\n");
class Damaged extends Error {}
function check(ok: unknown): asserts ok { if (!ok) throw new Damaged(); }
const validList = (value: unknown) => value == null || (Array.isArray(value) && value.every(isRow));

/** The history and the line of messages beside it can each have words the other lacks. */
function copiesOf(source: Row): Copy[] {
  const { history, messages } = source;
  const tree = row(history).messages;
  check((history == null || isRow(history)) && (tree == null || isRow(tree)) && validList(messages));
  const copies: Copy[] = [];
  const add = (entries: [string, unknown][], current?: string, line = false) => {
    const found = new Map<string, Old>();
    for (const [id, m] of entries) {
      check(words(id) && !found.has(id) && isRow(m) && (m.id == null || m.id === id) && (m.parentId == null || words(m.parentId))
        && (m.childrenIds == null || (Array.isArray(m.childrenIds) && m.childrenIds.every(words)))
        && (m.role == null || ["assistant", "user", "system"].includes(String(m.role))) && (m.model == null || typeof m.model === "string")
        && (typeof m.content === "string" || validList(m.content)) && validList(m.files) && rows(m.files).every((item) => Object.keys(item).length)
        && (m.content != null || m.files || m.error || m.model || m.role));
      found.set(id, { ...m, id, content: m.content === "" ? undefined : m.content });
    }
    if (found.size) copies.push({ messages: found, current, line });
  };
  add(Object.entries(row(tree)), words(row(history).currentId));
  let before: string | undefined;
  const line = rows(messages).map((m, index): [string, Old] => {
    const id = words(m.id) ?? "line:" + index;
    const message = { ...m, id };
    before = id;
    return [id, message];
  });
  add(line, before, true);
  return copies;
}

/** Resolve each path before joining equivalent nodes. A child of a merged answer follows that version. */
function treeOf(copies: Copy[], lose: Lose) {
  const all = new Map<string, Old[]>();
  const owner = new Map<Old, Copy>();
  const rank = new Map<Old, number>();
  const parents = new Map<string, Set<string>>();
  for (const copy of copies) for (const m of copy.messages.values()) {
    owner.set(m, copy);
    const versions = all.get(m.id) ?? [];
    versions.push(m);
    all.set(m.id, versions);
    if (Array.isArray(m.childrenIds)) for (const [index, id] of m.childrenIds.entries()) {
      parents.set(id, (parents.get(id) ?? new Set()).add(m.id));
      const child = copy.messages.get(id);
      if (child) {
        check(!child.parentId || child.parentId === m.id);
        child.parentId = m.id;
        rank.set(child, index);
      }
    }
  }
  for (const [id, versions] of all) {
    const candidates = parents.get(id);
    if (candidates?.size === 1) for (const m of versions) m.parentId ??= [...candidates][0];
    for (const field of ["parentId", "role", "model", "modelName", "selectedModelId", "timestamp", "files", "content", "sources", "citations", "error", "embeds", "code_executions"]) {
      const values = new Map(versions.filter((m) => m[field] != null).map((m) => [canonical(m[field]), m[field]]));
      if (values.size === 1) for (const m of versions) if (m[field] == null) m[field] = [...values.values()][0];
    }
  }
  // A flat list may omit a turn. Use its order only after considering both histories.
  for (const copy of copies) if (copy.line) {
    let previous: string | undefined;
    for (const m of copy.messages.values()) {
      if (m.parentId === undefined) m.parentId = previous;
      previous = m.id;
    }
  }
  const tree: { message: Old; parentId: string | null; id: string; order: number }[] = [];
  const known = new Map<string, string>();
  const resolved = new Map<Old, string | null>();
  const depthAt = new Map<Old, number>();
  const groups = new Map<string | null, typeof tree>();
  const detached = new Set<Old>();
  const parentOf = (m: Old, depth: number): Old | undefined => {
    const up = words(m.parentId);
    if (!up) return;
    const local = owner.get(m)?.messages.get(up);
    if (local) return local;
    const others = all.get(up) ?? [];
    // Equal original IDs can resolve to different versions along different paths.
    if (others.length && new Set(others.map((one) => place(one, depth + 1))).size === 1) return others[0];
    detached.add(m);
    return;
  };
  const place = (m: Old, depth = 0): string | null => {
    if (depth > DEPTH) throw new PackageError("tooLarge");
    if (resolved.has(m)) return resolved.get(m) ?? null;
    check(!depthAt.has(m));
    depthAt.set(m, 0);
    const parent = parentOf(m, depth);
    const parentId = parent ? place(parent, depth + 1) : null;
    const level = (parent && depthAt.get(parent) || 0) + 1;
    if (level > DEPTH) throw new PackageError("tooLarge");
    depthAt.set(m, level);
    const identity = (message: Old) => canonical([m.id, parentId, message.role, message.model, message.selectedModelId, message.files, message.error, message.sources, message.citations, message.embeds, message.code_executions]);
    if (m.done === false && typeof m.content === "string") {
      const full = all.get(m.id)?.find((one) => {
        if (one.done === false || typeof one.content !== "string" || !one.content.startsWith(String(m.content)) || identity(one) !== identity(m)) return false;
        const other = parentOf(one, depth);
        return (other ? place(other, depth + 1) : null) === parentId;
      });
      if (full) { m.content = full.content; m.done = true; }
    }
    const add = (message: Old) => {
      const key = canonical([identity(message), message.content]);
      const found = known.get(key);
      if (found) return found;
      const id = String(tree.length + 1);
      const group = groups.get(parentId) ?? [];
      const entry = { message, parentId, id, order: rank.get(m) ?? timeOf(m.timestamp) ?? 0 };
      group.push(entry);
      groups.set(parentId, group);
      tree.push(entry);
      known.set(key, id);
      return id;
    };
    const merged = words(row(m.merged).content);
    const hasResult = [m.embeds].flat().some(Boolean) || rows(m.code_executions).length || rows(m.sources).length || rows(m.citations).length;
    const keep = m.content || m.error || m.files || m.role === "user" || merged || hasResult;
    let id = m.role !== "system" && keep ? add(m) : parentId;
    if (merged && merged !== m.content) id = add({ id: m.id, role: m.role, model: m.model, timestamp: m.timestamp, content: merged, done: true, files: [] });
    resolved.set(m, id);
    return id;
  };
  let shown: string | null = null;
  for (const { messages, current } of copies) {
    for (const m of messages.values()) place(m);
    const selected = current && messages.get(current);
    if (!shown && selected) shown = resolved.get(selected) ?? null;
  }
  for (const siblings of groups.values()) siblings.sort((a, b) => a.order - b.order).forEach((entry, index) => { entry.order = index; });
  lose("parent", detached.size);
  return { tree, shown, all };
}

function titleOf(content: unknown) {
  const { row: about, opened } = row(content);
  const plain = row(row(about).chat);
  return [...rows(opened).map((copy) => copy.title), plain.title, row(about).title].map(words).find((one) => one && one !== "New Chat");
}

async function chatOf(id: string, content: unknown, context: Context): Promise<Conversation | NotRead> {
  const { row: about, opened } = row(content);
  const plain = row(row(about).chat);
  const named = titleOf(content);
  const not = (why: Unread): NotRead => ({ title: named?.slice(0, 200), why });
  if (!isRow(about) || !isRow(about.chat) || !Array.isArray(opened) || !opened.every(isRow)) return not("damaged");
  if (about.id !== id || !validList(plain.files)) return not("damaged");
  const { lose } = context;
  let result: ReturnType<typeof treeOf>;
  try {
    result = treeOf([...opened, plain].flatMap(copiesOf), lose);
  } catch (error) {
    if (error instanceof Damaged) return not("damaged");
    throw error;
  }
  const { tree, shown, all } = result;
  if (about.encrypted_data && !opened.length) {
    if (!tree.length) return not("locked");
    lose("sealed");
  }
  if (!tree.length) return not("damaged");
  const createdAt = timeOf(about.created_at) ?? 1;
  for (const item of rows(plain.files)) if (words(item.id)) context.file(String(item.id));
  const messages: Message[] = [];
  for (const one of tree) messages.push(...await messageOf(one, createdAt, context));
  const everything = tree.map(({ message }) => message);
  lose("system", [...all.values()].filter((versions) => versions.some((m) => m.role === "system")).length);
  const names = Object.fromEntries(everything.flatMap(({ model, modelName }) => words(model) && words(modelName) && model !== modelName ? [[model as string, modelName as string]] : []));
  lose("tags", rows([row(about.meta)]).flatMap(({ tags }) => Array.isArray(tags) ? tags : []).filter((tag) => tag !== "none").length);
  const { system, ...parameters } = row(plain.params);
  const own = [words(system), words(plain.system)].find((one) => one && one.trim() !== context.prompt);
  if (own) lose("prompts");
  if (Object.values(parameters).some((value) => value !== null && value !== undefined && value !== "")) lose("parameters");
  if (words(about.share_id)) lose("links");
  const attached = new Set(everything.flatMap(({ files }) => rows(files).map((file) => file.id)));
  lose("files", rows(plain.files).filter((file) => file.id && !attached.has(file.id)).length);
  const isRated = ({ rating, annotation }: Old) => Boolean(rating || row(annotation).rating || words(row(annotation).comment));
  lose("ratings", new Set([...everything.filter(isRated).map((message) => message.id), ...context.rated.get(id) ?? []]).size);

  const folder = words(about.folder_id);
  if (folder && !context.folders.has(folder)) lose("unfiled");
  const digest = await digestOf([about.title, plain.title, plain.history, plain.messages, plain.files, opened.map(({ title, history, messages, files }) => [title, history, messages, files]), [...context.used].sort(([a], [b]) => a < b ? -1 : 1)]);
  if (!messages[0]) return not("damaged");
  const chat: Conversation = {
    id, title: named ?? (cleanTitle(textOf(messages[0])) || "RedPill"), createdAt, updatedAt: timeOf(about.updated_at) ?? createdAt,
    pinned: about.pinned === true || undefined, archived: about.archived === true || undefined,
    project: folder && context.folders.has(folder) ? folder : undefined, names: Object.keys(names).length ? names : undefined,
    imported: { from: "RedPill", account: context.account, id, digest, at: context.now }, messages, chosen: {},
  };
  if (!shown && tree.some(({ order }) => order)) lose("shown");
  const selected = shown ? reveal(chat, shown) : chat;
  return fits(selected) ? selected : not("tooLarge");
}

async function messageOf({ message, parentId, id, order }: ReturnType<typeof treeOf>["tree"][number], chatAt: number, context: Context): Promise<Message[]> {
  const { lose } = context;
  const role = message.role === "user" || (!message.role && Array.isArray(message.models)) ? "user" : "assistant";
  const createdAt = timeOf(message.timestamp) ?? chatAt;
  const made: Message[] = [];
  if (role === "assistant" && !parentId) {
    parentId = id + "/before";
    made.push({ role: "user", id: parentId, parentId: null, order, createdAt: createdAt - 1, parts: [{ type: "text", text: context.lostBefore }] });
  }
  const parts = role === "user" ? [...await filesOf(message, context), ...await textParts(message, context)]
    : [...sourceParts(message, context), ...Array.isArray(message.content) ? await textParts(message, context) : await replyParts(contentOf(message), context), ...await filesOf(message, context)];
  if ([message.followUps].flat().filter(Boolean).length || message.usage || message.info) lose("details");
  // What code gave, and pages shown in the reply, stand beside its text, or in the line of a tool.
  if (rows(message.code_executions).length || [message.embeds].flat().filter(Boolean).length || hasEmbeds(contentOf(message))) lose("results");
  const base = { id, parentId, createdAt, order, parts };
  if (role === "user") return [...made, { role, ...base }];
  const failed = message.error;
  const reason = words(failed) ?? words(row(failed).content) ?? words(row(failed).detail) ?? (failed && failed !== true ? JSON.stringify(failed) : undefined);
  return [...made, {
    role: "assistant", imported: true, ...base, model: words(message.selectedModelId) ?? words(message.model) ?? "",
    status: failed ? "error" : message.done === false ? "interrupted" : "done", ...failed ? { error: { kind: "service", message: reason ?? "" } } : {},
    responses: [], run: { id, cursor: 0, at: createdAt, state: "over" },
  }];
}

/** As it was written: an indentation at its beginning says something too. */
const text = (value: string): MessagePart[] => value.trim() ? [{ type: "text", text: value }] : [];
/** The text beside a fold or a picture, without the empty lines between them. */
const beside = (value: string): MessagePart[] => text(value.replace(/^(?:[ \t]*\n)+/, "").trimEnd());

/** Text, and in it the pictures that the phone sent along. */
async function textParts(message: Old, context: Context): Promise<MessagePart[]> {
  if (!Array.isArray(message.content)) return text(contentOf(message));
  const parts: MessagePart[] = [];
  for (const part of rows(message.content)) {
    if (typeof part.text === "string") {
      const last = parts.at(-1);
      if (last?.type === "text") parts[parts.length - 1] = { type: "text", text: last.text + "\n\n" + part.text };
      else parts.push(...text(part.text));
    }
    else if (part.type === "image_url") parts.push(await pictureIn(String(row(part.image_url).url), undefined, context));
    else {
      context.lose("files");
      parts.push(...text(context.missing(words(part.name))));
    }
  }
  return parts;
}

/** Where a picture that is attached lies. Nothing for what is no picture. */
const pictureUrl = (item: Row) => item.type === "image" || String(item.content_type).startsWith("image/")
  ? words(item.url) ?? words(item.uri) ?? words(row(item.image_url).url) ?? `/files/${item.id}/content` : undefined;

/** Pictures and documents of a message. */
async function filesOf(message: Old, context: Context): Promise<MessagePart[]> {
  const { lose, files, missing } = context;
  const parts: MessagePart[] = [];
  let room = DOCUMENTS;
  for (const item of rows(message.files)) {
    const url = pictureUrl(item);
    if (url !== undefined) {
      parts.push(await pictureIn(url, words(item.name), context));
      continue;
    }
    const { id, name, mediaType, size, text: whole } = documentOf(item, files);
    context.file(id);
    if (!whole) {
      lose("files");
      parts.push({ type: "text", text: missing(name) });
      continue;
    }
    const read = fit({ unit: "percent", pieces: [whole], of: 1 }, room);
    context.charge(sizeOf(read.text));
    room -= sizeOf(read.text);
    if (read.extent) lose("cut");
    if (mediaType !== "text/plain") lose("originals");
    parts.push({ type: "file", id, name, mediaType, size, ...read });
  }
  return parts;
}

const AT_SERVER = /\/files\/([\w-]+)(?:\/content)?/;

async function pictureIn(url: string, name: string | undefined, { lose, missing, shrink, file: bytesOf, files, charge }: Context): Promise<MessagePart> {
  const file = AT_SERVER.exec(url)?.[1];
  const called = name ?? words(files.get(file ?? "")?.filename);
  const bytes = url.startsWith("data:") ? fromDataUrl(url) : file ? bytesOf(file) : undefined;
  try {
    let picture = bytes && withoutMetadata(bytes);
    if (bytes && shrink && (!picture || lengthOf(picture) > MAX_BLOB)) {
      picture = withoutMetadata(await shrink(bytes, SMALL));
      if (picture) lose("smaller");
    }
    if (bytes && picture && lengthOf(picture) <= MAX_BLOB) {
      charge(lengthOf(picture));
      return { type: "image", id: "", name: called ?? "image", dataUrl: `data:${picture.type};base64,${toBase64(picture.bytes)}` };
    }
  } catch (error) {
    if (error instanceof PackageError) throw error;
    // Of a kind that nothing here can show.
  }
  lose("pictures");
  return { type: "text", text: missing(called) };
}
const fromDataUrl = (url: string) => { try { return fromBase64(url.slice(url.indexOf(",") + 1)); } catch { return undefined; } };
const lengthOf = ({ bytes }: { bytes: Uint8Array }) => Math.ceil(bytes.length / 3) * 4 + 32;

// --- What a reply is made of ---

const BLOCK = /<details type="(reasoning|tool_calls|code_interpreter)"([^>]*)>\n?([\s\S]*?)\n?<\/details>\n?|^\s*<think(?:ing)?>([\s\S]*?)<\/think(?:ing)?>/g;
const PICTURE = /!\[([^\]]*)\]\((data:image\/[^)]+|[^()\s]*\/files\/[\w-]+\/content)\)/g;

/** The old app wrote thoughts, tools and code into the text, each in a fold. */
async function replyParts(content: string, context: Context): Promise<MessagePart[]> {
  const parts: MessagePart[] = [];
  let at = 0;
  for (const found of content.matchAll(BLOCK)) {
    parts.push(...await withPictures(content.slice(at, found.index), context));
    at = found.index + found[0].length;
    const [, type, attributes = "", body = "", thought] = found;
    if (thought !== undefined || type === "reasoning") {
      const said = (thought ?? plain(withoutSummary(body)).replace(/^> ?/gm, "")).trim();
      if (said) parts.push({ type: "reasoning", text: said, ms: (Number(attribute(attributes, "duration")) || 0) * 1000 });
    } else if (type === "tool_calls") parts.push(...await toolParts(attributes, parts.length, context));
    else parts.push(...beside([withoutSummary(body), outputOf(attribute(attributes, "output"))].filter(Boolean).join("\n\n")));
  }
  return at ? [...parts, ...await withPictures(content.slice(at), context)] : withPictures(content, context);
}

/** Pictures stand in the text by an address at the old server. Here they stand on their own. */
async function withPictures(content: string, context: Context): Promise<MessagePart[]> {
  const parts: MessagePart[] = [];
  let at = 0;
  for (const found of content.matchAll(PICTURE)) {
    parts.push(...beside(content.slice(at, found.index)), await pictureIn(found[2] ?? "", words(found[1]), context));
    at = found.index + found[0].length;
  }
  return at ? [...parts, ...beside(content.slice(at))] : text(content);
}

const withoutSummary = (body: string) => body.replace(/^\s*<summary>[\s\S]*?<\/summary>\n?/, "");
const SIGNS: Record<string, string> = { "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#x27;": "'", "&#39;": "'", "&amp;": "&" };
const plain = (escaped: string) => escaped.replace(/&(?:lt|gt|quot|#x27|#39|amp);/g, (sign) => SIGNS[sign] ?? sign);
const attribute = (attributes: string, name: string) => { const found = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attributes); return found ? plain(found[1] ?? "") : undefined; };
/** JSON, also where it was written as text once more. */
function valueOf(written: string | undefined): unknown {
  try {
    const value: unknown = JSON.parse(written ?? "");
    return typeof value === "string" ? (() => { try { return JSON.parse(value); } catch { return value; } })() : value;
  } catch {
    return written;
  }
}
const shown = (value: unknown) => typeof value === "string" ? value : JSON.stringify(value, null, 2);

async function toolParts(attributes: string, place: number, context: Context): Promise<MessagePart[]> {
  const input = valueOf(attribute(attributes, "arguments"));
  const result = attribute(attributes, "result");
  const part: ToolPart = {
    type: "tool", callId: attribute(attributes, "id") || `tool-${place}`, name: attribute(attributes, "name") || "tool", input: isRow(input) ? input : input ? { arguments: input } : {},
    ...result === undefined ? { state: "input-available" } : { state: "output-available", output: { text: shown(valueOf(result)) } },
  };
  const parts: MessagePart[] = [part];
  for (const file of rows(valueOf(attribute(attributes, "files")))) parts.push(await pictureIn(words(file.url) ?? "", words(file.name), context));
  return parts;
}

/** Whether a tool gave a page to show in the reply. */
const hasEmbeds = (content: string) => [...content.matchAll(BLOCK)].some(([, type, attributes = ""]) => {
  const embeds = type === "tool_calls" ? valueOf(attribute(attributes, "embeds")) : undefined;
  return Array.isArray(embeds) ? embeds.length > 0 : Boolean(embeds);
});

function outputOf(written: string | undefined): string {
  const output = valueOf(written);
  const said = isRow(output) ? [output.stdout, output.stderr, output.result].map((one) => one === undefined || one === null || one === "" ? "" : shown(one)).filter(Boolean).join("\n") : output ? shown(output) : "";
  const fence = "`".repeat([...said.matchAll(/`+/g)].reduce((max, [ticks]) => Math.max(max, ticks.length + 1), 3));
  return said && `${fence}\n${said}\n${fence}`;
}

/** What a reply was written from. The text names each as `[n]`, in the order of the first passage of each. */
function sourceParts(message: Old, { lose }: Context): MessagePart[] {
  const found = new Map<string, Source | undefined>();
  const asked = new Set<string>();
  for (const { queries, query } of rows(message.statusHistory)) for (const one of [...Array.isArray(queries) ? queries : [], query]) if (words(one)) asked.add(one as string);
  const all = rows(message.sources).length ? rows(message.sources) : rows(message.citations);
  for (const { source, document, metadata } of all) {
    const about = row(source);
    for (const [at] of (Array.isArray(document) ? document : []).entries()) {
      const meta = row(Array.isArray(metadata) ? metadata[at] : undefined);
      const from = String(meta.source ?? about.id ?? "N/A");
      if (found.has(from)) continue;
      const url = [from, words(about.url)].find((one) => one && /^https?:\/\//i.test(one) && one.length <= 2048);
      found.set(from, url ? { n: found.size + 1, url, title: words(meta.title) ?? words(meta.name) ?? words(about.name) ?? url } : undefined);
    }
  }
  if (all.length) lose("passages");
  const sources = [...found.values()].filter((source) => source !== undefined);
  // Some answers do not say what was searched for, and then it is named by what was found.
  return sources[0] ? [{ type: "search", query: [...asked].join(", ") || sources[0].title, sources }] : [];
}
