// The chats of the old RedPill Chat, from the package that its "Move my chats" saves. The package has
// the rows as the old server kept them, so all that is known of their form is here. They are those of
// Open WebUI, which the old app was made from; nothing of its code is used.
import { fit, sizeOf } from "../documents/document";
import type { ShrinkPicture } from "../attachments";
import { withoutMetadata } from "../image-metadata";
import { fromBase64, toBase64, toHex, utf8 } from "../service/bytes";
import { MAX_MEMORY } from "./memory";
import { cleanTitle } from "./reply";
import { reveal, textOf } from "./tree";
import { type AssistantMessage, type Conversation, MAX_INSTRUCTIONS, type Memory, type Message, type MessagePart, type Source, type ToolPart, type WholeProject } from "./types";

type Row = Record<string, unknown>;

/** What of the old chats has no place here, or cannot be read. */
export const LOSSES = [
  "pictures", "smaller", "originals", "files", "cut", "passages", "tags", "prompts", "parameters", "ratings", "details", "system",
  "links", "sealed", "folders", "instructions", "memories", "notes", "knowledge", "saved",
] as const;
export type Loss = typeof LOSSES[number];
export type Losses = Partial<Record<Loss, number>>;

/** Why a chat of the account does not come along. `elsewhere`: it is in another part of the package. */
export type Unread = "locked" | "failed" | "damaged" | "elsewhere";

/** A message with its old id as its id, and what it was made from. */
export type OldMessage = Message & { origin: Origin };
/** Kept with each message, so that a later package is known by it: the old id, and a hash of what was there. */
export interface Origin { id: string; hash: string }
/** All ids in it are old ones: whoever stores it gives it those of the vault. */
export type OldChat = Omit<Conversation, "messages"> & { messages: OldMessage[] };

export interface OldChats {
  source: "RedPill";
  account: { id?: string; email?: string };
  /** Every chat of the account that is readable in this file, without its messages. */
  chats: readonly Conversation[];
  /** Reads one with its messages. */
  read: (id: string) => Promise<OldChat>;
  unread: readonly { id: string; why: Unread }[];
  projects: WholeProject[];
  instructions: string;
  memories: Memory[];
  losses: Losses;
}

export interface OldOptions {
  now: number;
  /** Stands in the text where a file was. */
  missing: (name: string | undefined) => string;
  /** Stands for the question before a reply of which nothing is left. */
  lostBefore: string;
  shrink?: ShrinkPicture;
}

/** The entries of a file. Opened anew for each way through it, as what one may unpack is limited. */
export type OpenPackage = () => { names: readonly string[]; read: (path: string) => Promise<Uint8Array | undefined> };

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

export const MANIFEST = "redpill-chats.json";
const VERSION = 1;
/** Of a picture's text in a blob, which takes 10 MiB with its seal. */
const MAX_PICTURE = 10 * 1024 * 1024 - 1024;
const SMALL = 2048;
/** What the documents of one message may take in its record of 1 MiB. */
const DOCUMENTS = 600 * 1024;

/** Nothing when it is no such package, `newer` for one of a later form. */
export async function readOldPackage(open: OpenPackage, options: OldOptions): Promise<OldChats | "newer" | undefined> {
  const first = open();
  const manifest = row(await first.read(MANIFEST).then(jsonOf).catch(() => undefined));
  if (manifest.format !== "redpill-chats") return undefined;
  if (manifest.version !== VERSION) return Number(manifest.version) > VERSION ? "newer" : undefined;
  const sums = row(manifest.entries);
  /** An entry as the old app wrote it. Throws for one that is damaged. */
  const entry = async (from: typeof first, path: string): Promise<Uint8Array | undefined> => {
    const bytes = await from.read(path);
    if (bytes && await hashOf(bytes) !== row(sums[path]).sha256) throw new Error("This entry was changed.");
    return bytes;
  };
  const list = async (path: string) => rows(await entry(first, path).then(jsonOf).catch(() => undefined));

  const losses: Losses = {};
  const lose: Lose = (loss, count = 1) => { if (count) losses[loss] = (losses[loss] ?? 0) + count; };
  const files = new Map((await list("files.json")).map((file) => [String(file.id), file]));
  const folders = new Map((await list("folders.json")).map((folder) => [String(folder.id), folder]));
  const settings = row(await entry(first, "settings.json").then(jsonOf).catch(() => undefined));
  const prompt = words(row(settings.ui).system) ?? words(settings.system) ?? "";
  if (prompt.trim().length > MAX_INSTRUCTIONS) lose("instructions");

  const context = (from: typeof first, count: Lose): Context => ({
    ...options, lose: count, files, folders, prompt, bytesOf: (id) => entry(from, `files/${id}`).catch(() => undefined),
  });
  const chats: Conversation[] = [];
  const unread: { id: string; why: Unread }[] = [];
  for (const listed of rows(manifest.chats)) {
    const id = String(listed.id);
    if (listed.failed) unread.push({ id, why: "failed" });
    else if (manifest.part !== undefined && listed.part !== manifest.part) unread.push({ id, why: "elsewhere" });
    else {
      try {
        const chat = await chatOf(jsonOf(await entry(first, `chats/${id}.json`)), context(first, lose));
        if (typeof chat === "string") unread.push({ id, why: chat });
        else chats.push({ ...chat, messages: [] });
      } catch {
        unread.push({ id, why: "damaged" });
      }
    }
  }

  const memories = (await list("memories.json")).flatMap(({ id, content, created_at }): Memory[] => {
    const text = words(content)?.trim();
    if (!text) return [];
    if (text.length <= MAX_MEMORY) return [{ id: String(id), text, createdAt: timeOf(created_at) ?? options.now }];
    lose("memories");
    return [];
  });
  lose("notes", (await list("notes.json")).length);
  lose("knowledge", (await list("knowledge.json")).length);
  lose("saved", (await list("prompts.json")).length);
  const ids = new Set(chats.map(({ id }) => id));
  return {
    source: "RedPill", account: { id: words(row(manifest.account).id), email: words(row(manifest.account).email) }, chats, unread, losses, memories,
    projects: projectsOf(folders, files, lose), instructions: prompt.trim().slice(0, MAX_INSTRUCTIONS),
    async read(id) {
      if (!ids.has(id)) throw new Error("There is no such chat.");
      const from = open();
      const chat = await chatOf(jsonOf(await entry(from, `chats/${id}.json`)), context(from, () => {}));
      if (typeof chat === "string") throw new Error("This chat cannot be read.");
      return chat;
    },
  };
}

const jsonOf = (bytes: Uint8Array | undefined): unknown => bytes && JSON.parse(new TextDecoder().decode(bytes));

type Lose = (loss: Loss, count?: number) => void;
interface Context extends OldOptions {
  lose: Lose;
  files: ReadonlyMap<string, Row>;
  folders: ReadonlyMap<string, Row>;
  /** What the user told every reply. */
  prompt: string;
  bytesOf: (file: string) => Promise<Uint8Array | undefined>;
}

/** A folder in a folder is a project by both names. */
function projectsOf(folders: ReadonlyMap<string, Row>, files: ReadonlyMap<string, Row>, lose: Lose): WholeProject[] {
  return [...folders].map(([id, folder]) => {
    const names: string[] = [];
    const seen = new Set<string>();
    for (let at: string | undefined = id; at && folders.has(at) && !seen.has(at); at = words(folders.get(at)!.parent_id)) {
      seen.add(at);
      names.unshift(words(folders.get(at)!.name) ?? "");
    }
    if (words(row(folder.meta).background_image_url) || words(row(folder.meta).icon)) lose("folders");
    return {
      id, name: names.filter(Boolean).join(" / ") || "RedPill", instructions: words(row(folder.data).system_prompt) ?? "", createdAt: timeOf(folder.created_at) ?? 0,
      files: rows(row(folder.data).files).flatMap((item) => {
        const { id: file, name, mediaType, size, text } = documentOf(item, files);
        if (!text) {
          lose("files");
          return [];
        }
        if (mediaType !== "text/plain") lose("originals");
        return [{ id: file, name, mediaType, size, text, textSize: utf8(text).length }];
      }),
    };
  });
}

/** What is known of a document: with the chat, or in the list of files. */
function documentOf(item: Row, files: ReadonlyMap<string, Row>) {
  const inside = row(item.file);
  const id = words(item.id) ?? words(inside.id) ?? "";
  const kept = files.get(id) ?? {};
  const meta = { ...row(inside.meta), ...row(kept.meta) };
  const name = words(item.name) ?? words(meta.name) ?? words(kept.filename) ?? words(inside.filename) ?? "file";
  const text = words(kept.text) ?? words(row(inside.data).content) ?? words(item.content) ?? words(rows(item.docs).map((doc) => words(doc.content) ?? "").join("\n\n"));
  return { id, name, text, mediaType: words(meta.content_type) ?? words(item.mimeType) ?? "text/plain", size: Number(meta.size ?? item.size) || (text ? utf8(text).length : 0) };
}

// --- One chat ---

/** A message of the old history with the id it is stored under there. */
type Old = Row & { id: string };

async function chatOf(content: unknown, context: Context): Promise<OldChat | Unread> {
  const { row: whole, opened } = row(content);
  const about = row(whole);
  const id = words(about.id);
  if (!id) return "damaged";
  const plain = row(about.chat);
  const copies = [...rows(opened), ...plain.history || plain.messages ? [plain] : []].map(copyOf);
  const messages = joinedCopies(copies.map(({ messages }) => messages));
  const { lose } = context;
  if (typeof about.encrypted_data === "string" && !rows(opened).length) {
    // What stands beside a sealed part may be all of the chat, or nothing that was written.
    if (![...messages.values()].flat().some((message) => contentOf(message).trim())) return "locked";
    lose("sealed");
  }
  if (!messages.size) return "damaged";
  const createdAt = timeOf(about.created_at) ?? context.now;
  const fullest = copies.reduce((one, other) => other.messages.size > one.messages.size ? other : one);
  const tree = treeOf(messages, context);
  const made: OldMessage[] = [];
  for (const old of tree) made.push(...await messagesOf(old, createdAt, context));
  if (!made.length) return "damaged";
  const names = Object.fromEntries([...messages.values()].flatMap((versions) => versions.flatMap(({ model, modelName }) => words(model) && words(modelName) && model !== modelName ? [[model as string, modelName as string]] : [])));
  // A write without the key left this name beside the sealed part.
  const title = [...rows(opened).map((copy) => copy.title), plain.title, about.title].map(words).find((one) => one && one !== "New Chat");

  lose("tags", rows([row(about.meta)]).flatMap(({ tags }) => Array.isArray(tags) ? tags : []).filter((tag) => tag !== "none").length);
  const { system, ...parameters } = row(plain.params);
  const own = [words(system), words(plain.system)].find((one) => one && one.trim() !== context.prompt.trim());
  if (own) lose("prompts");
  if (Object.values(parameters).some((value) => value !== null && value !== undefined && value !== "")) lose("parameters");
  if (words(about.share_id)) lose("links");
  const attached = new Set([...messages.values()].flat().flatMap(({ files }) => rows(files).map((file) => file.id)));
  lose("files", rows(plain.files).filter((file) => file.id && !attached.has(file.id)).length);

  const folder = words(about.folder_id);
  const chat: OldChat = {
    id, title: title ?? (cleanTitle(textOf(made[0]!)) || "RedPill"), createdAt, updatedAt: timeOf(about.updated_at) ?? createdAt,
    pinned: about.pinned === true || undefined, archived: about.archived === true || undefined,
    project: folder && context.folders.has(folder) ? folder : undefined, names: Object.keys(names).length ? names : undefined,
    imported: { from: "RedPill", id, at: context.now }, messages: made.sort((a, b) => a.createdAt - b.createdAt), chosen: {},
  };
  const shown = fullest.current && made.some(({ id }) => id === fullest.current) ? fullest.current : undefined;
  return shown ? { ...chat, chosen: reveal(chat as Conversation, shown).chosen } : chat;
}

/** One copy of a history. Very old chats are one line of messages. */
function copyOf(copy: Row): { messages: Map<string, Old>; current?: string } {
  const history = row(copy.history);
  if (isRow(history.messages)) {
    const messages = Object.entries(history.messages).flatMap(([id, message]): [string, Old][] => isRow(message) ? [[id, { ...message, id }]] : []);
    return { messages: new Map(messages), current: words(history.currentId) };
  }
  const line = rows(copy.messages).map((message, at) => ({ ...message, id: words(message.id) ?? `message-${at}` }));
  return { messages: new Map(line.map((message, at) => [message.id, { parentId: line[at - 1]?.id ?? null, ...message }])), current: line.at(-1)?.id };
}

/** What is written in it, whatever its form. */
const contentOf = ({ content }: Row): string => typeof content === "string" ? content
  : rows(content).flatMap((part) => words(part.text) ?? []).join("\n\n");

/**
 * The server could write a message into the plain copy or the sealed one, whole or only what was new. So
 * what one copy lacks comes from the other, and where both have another text both stay, as versions.
 */
function joinedCopies(copies: readonly ReadonlyMap<string, Old>[]): Map<string, Old[]> {
  const all = new Map<string, Old[]>();
  for (const copy of copies) for (const [id, message] of copy) {
    const known = all.get(id) ?? [];
    const text = contentOf(message).trim();
    const same = known.findIndex((other) => { const there = contentOf(other).trim(); return there.includes(text) || text.includes(there); });
    if (same < 0) all.set(id, [...known, { ...known[0], ...defined(message) } as Old]);
    else {
      const other = known[same]!;
      const [more, less] = contentOf(other).length >= contentOf(message).length ? [other, message] : [message, other];
      const children = [...new Set([other, message].flatMap(({ childrenIds }) => Array.isArray(childrenIds) ? childrenIds : []))];
      all.set(id, known.map((one, at) => at === same ? { ...less, ...defined(more), childrenIds: children } as Old : one));
    }
  }
  return all;
}

const defined = (message: Row): Row => Object.fromEntries(Object.entries(message).filter(([, value]) => value !== undefined && value !== null && value !== "" && !(Array.isArray(value) && !value.length)));

interface Placed { message: Old; versions: Old[]; role: Message["role"]; parentId: string | null }

/** Each message under the one it follows, those that say so or whose parent does. */
function treeOf(messages: ReadonlyMap<string, Old[]>, { lose }: Context): Placed[] {
  const parents = new Map<string, string>();
  for (const [id, [message]] of messages) for (const child of Array.isArray(message!.childrenIds) ? message!.childrenIds : []) if (messages.has(child)) parents.set(child, id);
  const parentOf = (id: string): string | undefined => {
    const own = words(messages.get(id)![0]!.parentId);
    return own && messages.has(own) ? own : parents.get(id);
  };
  const isSystem = (id: string) => messages.get(id)![0]!.role === "system";
  const placed: Placed[] = [];
  const children = new Set([...messages.keys()].map(parentOf));
  for (const [id, versions] of messages) {
    if (isSystem(id)) {
      lose("system");
      continue;
    }
    const [message] = versions;
    const seen = new Set([id]);
    let parent = parentOf(id);
    while (parent && isSystem(parent) && !seen.has(parent)) { seen.add(parent); parent = parentOf(parent); }
    // Damaged data may lead back to where it began: then the first of them begins the chat.
    for (let at = parent; at; at = parentOf(at)) {
      if (!seen.has(at)) { seen.add(at); continue; }
      if (![...seen].some((one) => placed.some(({ message }) => message.id === one))) parent = undefined;
      break;
    }
    // Only replies are written without their role.
    const role = message!.role === "user" || (message!.role !== "assistant" && Array.isArray(message!.models)) ? "user" : "assistant";
    // The server notes a reply before it begins. If nothing came, it says nothing.
    const empty = role === "assistant" && !contentOf(message!).trim() && !rows(message!.files).length && !message!.error && !words(row(message!.merged).content);
    if (!empty || children.has(id)) placed.push({ message: message!, versions, role, parentId: parent ?? null });
  }
  return placed;
}

/** The message with its other versions, and with the question before it if that is lost. */
async function messagesOf({ message, versions, role, parentId }: Placed, chatAt: number, context: Context): Promise<OldMessage[]> {
  const { lose } = context;
  const createdAt = timeOf(message.timestamp) ?? chatAt;
  const made: OldMessage[] = [];
  let parent = parentId;
  if (role === "assistant" && !parent) {
    parent = `${message.id}/before`;
    made.push({ role: "user", id: parent, parentId: null, createdAt: createdAt - 1, parts: [{ type: "text", text: context.lostBefore }], origin: { id: parent, hash: "" } });
  }
  if (message.rating || row(message.annotation).rating || words(row(message.annotation).comment)) lose("ratings");
  if (rows(message.followUps).length || Array.isArray(message.followUps) && message.followUps.length || message.usage || message.info) lose("details");
  const merged = words(row(message.merged).content);
  for (const [at, version] of [...versions, ...merged ? [{ ...message, content: merged, files: [], sources: [], error: undefined, done: true }] : []].entries()) {
    const id = at < versions.length ? at ? `${message.id}/${at + 1}` : message.id : `${message.id}/merged`;
    const origin = { id, hash: await hashOf(utf8(JSON.stringify([role, contentOf(version), rows(version.files).map(({ id, url }) => id ?? url), version.error ?? null]))) };
    const base = { id, parentId: parent, createdAt: createdAt + at, origin };
    if (role === "user") {
      made.push({ role, ...base, parts: [...await filesOf(version, id, context), ...await textParts(version, id, context)] });
      continue;
    }
    const failed = version.error;
    const reason = words(failed) ?? words(row(failed).content) ?? words(row(failed).detail) ?? (failed && failed !== true ? JSON.stringify(failed) : undefined);
    made.push({
      role, imported: true, ...base, model: words(version.selectedModelId) ?? words(version.model) ?? "",
      parts: [...sourceParts(version, context), ...await replyParts(contentOf(version), id, context), ...await filesOf(version, id, context)],
      status: failed ? "error" : version.done === false ? "interrupted" : "done", ...failed ? { error: { kind: "service", message: reason ?? "" } } : {},
      responses: [], run: { id, cursor: 0, at: createdAt, state: "over" },
    } satisfies AssistantMessage & { origin: Origin });
  }
  return made;
}

const text = (value: string): MessagePart[] => value.trim() ? [{ type: "text", text: value.trim() }] : [];

/** Text, and in it the pictures that the phone sent along. */
async function textParts(message: Old, id: string, context: Context): Promise<MessagePart[]> {
  if (!Array.isArray(message.content)) return text(contentOf(message));
  const parts: MessagePart[] = [];
  for (const [at, part] of rows(message.content).entries()) {
    if (words(part.text)) parts.push(...text(part.text as string));
    else if (part.type === "image_url") parts.push(...await pictureParts(String(row(part.image_url).url), undefined, `${id}/content-${at}`, context));
  }
  return parts;
}

/** Pictures and documents of a message. */
async function filesOf(message: Old, id: string, context: Context): Promise<MessagePart[]> {
  const { lose, files, missing } = context;
  const parts: MessagePart[] = [];
  let room = DOCUMENTS;
  for (const [at, item] of rows(message.files).entries()) {
    const url = words(item.url) ?? words(item.uri) ?? words(row(item.image_url).url);
    if (item.type === "image" || String(item.content_type).startsWith("image/")) {
      parts.push(...await pictureParts(url ?? `/files/${item.id}/content`, words(item.name), `${id}/file-${at}`, context));
      continue;
    }
    const { name, mediaType, size, text: whole } = documentOf(item, files);
    if (!whole) {
      lose("files");
      parts.push(...text(missing(name)));
      continue;
    }
    const read = fit({ unit: "percent", pieces: [whole], of: 1 }, room);
    room -= sizeOf(read.text);
    if (read.extent) lose("cut");
    if (mediaType !== "text/plain") lose("originals");
    parts.push({ type: "file", id: `${id}/file-${at}`, name, mediaType, size, ...read });
  }
  return parts;
}

const AT_SERVER = /\/files\/([\w-]+)(?:\/content)?/;

async function pictureParts(url: string, name: string | undefined, id: string, { lose, missing, shrink, bytesOf, files }: Context): Promise<MessagePart[]> {
  const file = AT_SERVER.exec(url)?.[1];
  const called = name ?? words(files.get(file ?? "")?.filename) ?? "image";
  try {
    const bytes = url.startsWith("data:") ? fromBase64(url.slice(url.indexOf(",") + 1)) : file ? await bytesOf(file) : undefined;
    let picture = bytes && withoutMetadata(bytes);
    if (bytes && shrink && (!picture || lengthOf(picture) > MAX_PICTURE)) {
      picture = withoutMetadata(await shrink(bytes, SMALL));
      lose("smaller");
    }
    if (picture && lengthOf(picture) <= MAX_PICTURE) return [{ type: "image", id, name: called, dataUrl: `data:${picture.type};base64,${toBase64(picture.bytes)}` }];
  } catch {
    // Damaged, or of a kind that nothing here can show.
  }
  lose("pictures");
  return text(missing(name ?? words(files.get(file ?? "")?.filename)));
}
const lengthOf = ({ bytes }: { bytes: Uint8Array }) => Math.ceil(bytes.length / 3) * 4 + 32;

// --- What a reply is made of ---

const BLOCK = /<details type="(reasoning|tool_calls|code_interpreter)"([^>]*)>\n?([\s\S]*?)\n?<\/details>\n?|^\s*<think(?:ing)?>([\s\S]*?)<\/think(?:ing)?>/g;
const PICTURE = /!\[([^\]]*)\]\((data:image\/[^)]+|[^()\s]*\/files\/[\w-]+\/content)\)/g;

/** The old app wrote thoughts, tools and code into the text, each in a fold. */
async function replyParts(content: string, id: string, context: Context): Promise<MessagePart[]> {
  const parts: MessagePart[] = [];
  let at = 0;
  for (const found of content.matchAll(BLOCK)) {
    parts.push(...await withPictures(content.slice(at, found.index), at, id, context));
    at = found.index + found[0].length;
    const [, type, attributes = "", body = "", thought] = found;
    if (thought !== undefined || type === "reasoning") {
      const said = (thought ?? plain(withoutSummary(body)).replace(/^> ?/gm, "")).trim();
      if (said) parts.push({ type: "reasoning", text: said, ms: (Number(attribute(attributes, "duration")) || 0) * 1000 });
    } else if (type === "tool_calls") parts.push(...await toolParts(attributes, parts.length, id, context));
    else parts.push(...text([withoutSummary(body), outputOf(attribute(attributes, "output"))].filter(Boolean).join("\n\n")));
  }
  return [...parts, ...await withPictures(content.slice(at), at, id, context)];
}

/** Pictures stand in the text by an address at the old server. Here they stand on their own. */
async function withPictures(content: string, from: number, id: string, context: Context): Promise<MessagePart[]> {
  const parts: MessagePart[] = [];
  let at = 0;
  for (const found of content.matchAll(PICTURE)) {
    parts.push(...text(content.slice(at, found.index)), ...await pictureParts(found[2]!, words(found[1]), `${id}/text-${from + found.index}`, context));
    at = found.index + found[0].length;
  }
  return [...parts, ...text(content.slice(at))];
}

const withoutSummary = (body: string) => body.replace(/^\s*<summary>[\s\S]*?<\/summary>\n?/, "");
const SIGNS: Record<string, string> = { "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#x27;": "'", "&#39;": "'", "&amp;": "&" };
const plain = (escaped: string) => escaped.replace(/&(?:lt|gt|quot|#x27|#39|amp);/g, (sign) => SIGNS[sign]!);
const attribute = (attributes: string, name: string) => { const found = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attributes); return found ? plain(found[1]!) : undefined; };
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

async function toolParts(attributes: string, place: number, id: string, context: Context): Promise<MessagePart[]> {
  const input = valueOf(attribute(attributes, "arguments"));
  const result = attribute(attributes, "result");
  const part: ToolPart = {
    type: "tool", callId: attribute(attributes, "id") || `${id}/${place}`, name: attribute(attributes, "name") || "tool", input: isRow(input) ? input : input ? { arguments: input } : {},
    ...result === undefined ? { state: "input-available" } : { state: "output-available", output: { text: shown(valueOf(result)) } },
  };
  const pictures = await Promise.all(rows(valueOf(attribute(attributes, "files"))).map((file, at) => pictureParts(words(file.url) ?? "", words(file.name), `${id}/tool-${place}-${at}`, context)));
  return [part, ...pictures.flat()];
}

function outputOf(written: string | undefined): string {
  const output = valueOf(written);
  const said = isRow(output) ? [output.stdout, output.stderr, output.result].map((one) => one === undefined || one === null || one === "" ? "" : shown(one)).filter(Boolean).join("\n") : output ? shown(output) : "";
  const fence = "`".repeat(Math.max(3, ...[...said.matchAll(/`+/g)].map(([ticks]) => ticks.length + 1)));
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
  if (found.size) lose("passages");
  const sources = [...found.values()].filter((source) => source !== undefined);
  return sources.length ? [{ type: "search", query: [...asked].join(", "), sources }] : [];
}
