// Chats from the exports of ChatGPT and Claude, and from our own. What the first two leave unsaid was
// learned from LibreChat (MIT, https://github.com/danny-avila/LibreChat, packages/api/src/conversations
// and packages/api/src/import): which nodes ChatGPT never showed, and how the messages follow each other.
import { withoutMetadata } from "../image-metadata";
import { fromBase64, toBase64, utf8 } from "../service/bytes";
import { MAX_MEMORY } from "./memory";
import { cleanName } from "./names";
import { cleanTitle } from "./reply";
import { type StoredDocument, validDocument } from "./stored";
import { filesGivenIn, reveal, textOf, withoutFile } from "./tree";
import { type AssistantMessage, type Conversation, type Extent, type ImagePart, type ImportSource, MAX_INSTRUCTIONS, type Memory, type Message, type MessagePart, type SearchPart, type WholeProject } from "./types";

type Row = Record<string, unknown>;

/** Of a document there is only what another app read: nobody can tell whether its file had more. */
const READ_ELSEWHERE: Extent = { unit: "percent", read: 100, of: 100 };

export interface ImportedChats {
  source: ImportSource;
  chats: Conversation[];
  /** Those that the chats name as theirs. */
  projects: WholeProject[];
  /** What every reply was told, in an export of ours. */
  instructions: string;
  memories: Memory[];
  /** Images, recordings and files whose content does not come along. */
  files: number;
  /** Documents written beside a chat: canvases and artifacts. */
  documents: number;
  /** Chats that could not be read. */
  unreadable: number;
}

/** One message of an export. One without parts was never shown: those after it follow the one before it. */
interface Node {
  id: string;
  parent: string | undefined;
  role: Message["role"];
  createdAt: number;
  undated?: true;
  model: string;
  parts: MessagePart[];
}

interface Exported {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  archived?: boolean;
  /** The message the user saw last. */
  current: string | undefined;
  nodes: Node[];
  files: number;
  documents: number;
}

export interface ImportOptions {
  newId: () => string;
  now: number;
  /** Stands in the text where a file was. */
  missing: (name: string | undefined) => string;
}

const isRow = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value);
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.filter(isRow) : [];
const row = (value: unknown): Row => isRow(value) ? value : {};
const words = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value : undefined;
const isTime = (value: unknown): value is number => typeof value === "number" && value > 0 && value < 8.64e15;
/** ChatGPT counts seconds, Claude writes dates. */
const timeOf = (value: unknown): number | undefined => {
  const time = typeof value === "number" ? value * 1000 : typeof value === "string" ? Date.parse(value) : NaN;
  return isTime(time) ? Math.round(time) : undefined;
};
/** Without a time of its own a message still needs a place among the others. */
const writtenAt = (time: number | undefined, place: number) => time === undefined ? { createdAt: place, undated: true as const } : { createdAt: time };

/** Where a chat came from first. Two chats with one origin are the same chat. */
export const originOf = ({ id, imported }: Pick<Conversation, "id" | "imported">) => imported?.from === "RedPill"
  ? JSON.stringify([imported.from, imported.account, imported.id, imported.digest]) : `${imported?.from ?? "Phala"} ${imported?.id ?? id}`;

/** The chats of one `conversations.json`, or of a file of ours. Nothing when it is neither. */
export function readExport(content: unknown, options: ImportOptions): ImportedChats | undefined {
  if (isRow(content)) return ownExport(content, options);
  if (!Array.isArray(content)) return undefined;
  const first = rows(content).find((chat) => isRow(chat.mapping) || Array.isArray(chat.chat_messages));
  if (!first) return undefined;
  const source: ImportSource = isRow(first.mapping) ? "ChatGPT" : "Claude";
  const read = source === "ChatGPT" ? chatGpt : claude;
  const result: ImportedChats = { source, chats: [], projects: [], instructions: "", memories: [], files: 0, documents: 0, unreadable: 0 };
  for (const item of content) {
    const exported = isRow(item) ? read(item, options) : undefined;
    if (!exported) {
      result.unreadable += 1;
      continue;
    }
    const chat = chatOf(exported, source, options);
    // Nothing was ever written in it.
    if (!chat) continue;
    result.chats.push(chat);
    result.files += exported.files;
    result.documents += exported.documents;
  }
  return result;
}

/** The file is checked like any other: someone may have changed it. */
function ownExport({ version, conversations, projects, settings }: Row, options: ImportOptions): ImportedChats | undefined {
  if (version !== 1 || !Array.isArray(conversations)) return undefined;
  const { instructions, memories } = row(settings);
  const result: ImportedChats = {
    source: "Phala", chats: [], projects: rows(projects).flatMap(ownProject), files: 0, documents: 0, unreadable: 0,
    instructions: (words(instructions) ?? "").trim().slice(0, MAX_INSTRUCTIONS),
    // The messages they were kept from get new ids.
    memories: rows(memories).flatMap(({ text, createdAt }) => {
      const kept = words(text);
      return kept && kept.length <= MAX_MEMORY ? { id: options.newId(), text: kept, createdAt: Number(createdAt) || options.now } : [];
    }),
  };
  for (const item of conversations) {
    const chat = ownChat(row(item), options);
    if (!chat) {
      result.unreadable += 1;
      continue;
    }
    result.chats.push(chat);
    const pictures = (messages: readonly Row[]) => messages.flatMap(({ parts }) => rows(parts)).filter(({ type }) => type === "image").length;
    // Damaged pictures, and the files that a model gave, whose bytes the file does not have.
    result.files += pictures(rows(row(item).messages)) - pictures(chat.messages as unknown as Row[]) + chat.messages.flatMap(filesGivenIn).length;
  }
  return result;
}

function ownProject({ id, name, instructions, files, createdAt }: Row): WholeProject[] {
  if (!words(id) || !words(name)) return [];
  return [{
    id: id as string, name: name as string, instructions: words(instructions) ?? "", createdAt: Number(createdAt) || 0,
    files: rows(files).flatMap((file) => words(file.id) && words(file.name) && words(file.text) ? file as unknown as WholeProject["files"][number] : []),
  }];
}

/**
 * With new ids, as nothing may be stored twice under one. Receipts stay behind: nothing here can
 * tell whether one belongs to the text beside it. Nor does a file decide what a chat may do.
 */
function ownChat(chat: Row, { newId, now, missing }: ImportOptions): Conversation | undefined {
  const id = words(chat.id);
  const found = rows(chat.messages).filter((message) => words(message.id) && (message.role === "user" || message.role === "assistant"));
  if (!id || !found.length) return undefined;
  const ids = new Map(found.map((message) => [message.id, newId()]));
  // As long as the message it began from is unknown, a document is still one of the chat.
  const restored = new Map<string, string>();
  const documents = rows(chat.documents).flatMap(({ id, from, text, copy }): StoredDocument[] => {
    const one: StoredDocument = { role: "document", id: newId(), from: ids.get(from) ?? "", session: newId(), text: text as string, ...copy === true && { copy } };
    if (!validDocument(one)) return [];
    if (typeof id === "string") restored.set(id, one.id);
    return [one];
  });
  let whole = !chat.partial && Array.isArray(chat.messages) && found.length === chat.messages.length && ids.size === found.length;
  const messages = found.map((message): Message => {
    const createdAt = isTime(message.createdAt) ? message.createdAt : undefined;
    const base = {
      id: ids.get(message.id)!, parentId: ids.get(message.parentId) ?? null, ...writtenAt(message.undated === true ? undefined : createdAt, createdAt ?? now), erased: message.erased === true || undefined,
      ...Number.isSafeInteger(message.order) && { order: Number(message.order) },
      parts: rows(message.parts).filter(isPart).map((part) => {
        if (part.type === "image") return ownImage(part, newId(), missing);
        if (part.type === "file") return { ...part, id: newId() };
        if (part.type === "tool" && part.name.startsWith("document_") && part.output?.text) {
          const text = restored.get(part.output.text);
          if (text) return withoutFile({ ...part, output: { ...part.output, text } });
        }
        return withoutFile(part);
      }),
    };
    if (!Array.isArray(message.parts) || message.parts.length !== base.parts.length || (message.parentId && !base.parentId)
      || rows(message.parts).some((part, index) => part.type === "image" && base.parts[index]?.type !== "image")) whole = false;
    if (message.role === "user") return { role: "user", ...base };
    const { model, status, truncated, finishReason, error } = message as unknown as AssistantMessage;
    return {
      role: "assistant", imported: true, ...base, model: words(model) ?? "", status: status === "streaming" ? "interrupted" : status, truncated, finishReason, error,
      responses: [], run: { id: newId(), cursor: 0, at: base.createdAt, state: "over" },
    };
  });
  const { title, renamed, pinned, archived, project } = chat as Partial<Conversation>;
  const createdAt = Number(chat.createdAt) || now;
  const origin = row(chat.imported);
  const old = origin.from === "RedPill" && whole && words(origin.account) && words(origin.digest)
    ? { account: words(origin.account), digest: words(origin.digest) } : undefined;
  return {
    id: newId(), title: words(title) ?? "", renamed, pinned, archived, project, createdAt, updatedAt: Number(chat.updatedAt) || createdAt, messages, ...documents.length && { documents },
    imported: { ...(words(origin.from) && words(origin.id) && (origin.from !== "RedPill" || old) ? { ...old, from: origin.from as ImportSource, id: origin.id as string } : { from: "Phala", id }), at: now },
    chosen: Object.fromEntries(Object.entries(row(chat.chosen)).flatMap(([parent, child]) => ids.has(child) && (!parent || ids.has(parent)) ? [[ids.get(parent) ?? "", ids.get(child)!]] : [])),
  };
}

/** Without metadata, as when it is added to a message: the file may be older than that rule. */
function ownImage(part: ImagePart, id: string, missing: ImportOptions["missing"]): MessagePart {
  try {
    const picture = withoutMetadata(fromBase64(part.dataUrl.slice(part.dataUrl.indexOf(",") + 1)));
    if (picture) return { ...part, id, dataUrl: `data:${picture.type};base64,${toBase64(picture.bytes)}` };
  } catch {
    // Damaged, or no picture.
  }
  return { type: "text", text: missing(part.name) };
}

/** Whether a part can be shown. One of a kind that this version does not know may stay. */
const isPart = (part: Row): part is Row & MessagePart => {
  if (part.type === "text" || part.type === "reasoning") return typeof part.text === "string";
  if (part.type === "image") return typeof part.dataUrl === "string" && part.dataUrl.startsWith("data:image/") && typeof part.name === "string";
  if (part.type === "file") return typeof part.text === "string" && typeof part.name === "string";
  if (part.type === "search") return typeof part.query === "string" && (part.error === undefined || SEARCH_ERRORS.has(part.error)) && (part.sources === undefined || Array.isArray(part.sources) && part.sources.every(isSource))
    && (part.results === undefined || Array.isArray(part.results) && part.results.every((result) => isRow(result) && isSource({ n: 0, ...result })));
  if (part.type === "step") return typeof part.title === "string" && Number.isSafeInteger(part.index) && (part.notes === undefined || typeof part.notes === "string");
  if (part.type === "outcome") return Number.isSafeInteger(part.done) && Number.isSafeInteger(part.of) && (part.reason === undefined || typeof part.reason === "string");
  if (part.type === "steer") return typeof part.text === "string";
  if (part.type === "page") return typeof part.address === "string" && (part.error === undefined || typeof part.error === "string") && (part.read === undefined || isSource(part.read) && typeof row(part.read).text === "string")
    && (part.passages === undefined || Array.isArray(part.passages) && part.passages.every((passage) => isRow(passage) && typeof passage.text === "string" && Number.isSafeInteger(passage.start)));
  if (part.type === "tool") return typeof part.name === "string" && isRow(part.input) && (part.output === undefined || isRow(part.output) && (part.output.text === undefined || typeof part.output.text === "string") && isGiven(part.output.file));
  return typeof part.type === "string";
};

const SEARCH_ERRORS: ReadonlySet<unknown> = new Set<SearchPart["error"]>(["limit", "empty", "unreachable"]);
const isGiven = (value: unknown) => value === undefined || isRow(value) && typeof value.name === "string" && typeof value.size === "number";
const isSource = (value: unknown) => isRow(value) && Number.isSafeInteger(value.n) && typeof value.title === "string" && typeof value.url === "string" && /^https?:\/\//i.test(value.url);

function chatGpt(chat: Row, { now, missing }: ImportOptions): Exported | undefined {
  const id = words(chat.conversation_id) ?? words(chat.id);
  if (!id || !isRow(chat.mapping)) return undefined;
  const createdAt = timeOf(chat.create_time) ?? now;
  let files = 0;
  let documents = 0;
  const nodes = Object.entries(chat.mapping).map(([nodeId, value]): Node => {
    const message = row(row(value).message);
    const metadata = row(message.metadata);
    const author = row(message.author).role;
    const content = row(message.content);
    const parts: MessagePart[] = [];
    const kind = content.content_type;
    const pieces = Array.isArray(content.parts) ? content.parts : [];
    const images = rows(pieces).filter(({ content_type }) => content_type === "image_asset_pointer").length;
    const recipient = words(message.recipient) ?? "all";
    if (author === "assistant" && /^canmore\.create/.test(recipient)) documents += 1;
    const hidden = metadata.is_visually_hidden_from_conversation === true || recipient !== "all"
      // What a tool made shows only when it is an image.
      || !(author === "user" || author === "assistant" || (author === "tool" && images > 0));
    if (!hidden && kind === "thoughts") {
      const thoughts = rows(content.thoughts).flatMap(({ summary, content: thought }) => words(thought) ?? words(summary) ?? []);
      if (thoughts.length) parts.push({ type: "reasoning", text: thoughts.join("\n\n"), ms: 0 });
    } else if (!hidden && (kind === "text" || kind === "multimodal_text")) {
      const names = rows(metadata.attachments).map(({ name }) => words(name));
      const lost = names.length ? names : Array.from({ length: images }, () => undefined);
      files += lost.length;
      const text = author === "tool" ? undefined : pieces.flatMap((piece) => words(piece) ?? words(row(piece).text) ?? []).join("\n\n");
      parts.push(...textParts([...lost.map(missing), text && withoutMarks(text, metadata)]));
    } else if (!hidden && kind === "code" && words(content.text)) {
      parts.push(...textParts([`\`\`\`${words(content.language) ?? ""}\n${content.text}\n\`\`\``]));
    }
    return {
      id: nodeId, parent: words(row(value).parent), role: author === "user" ? "user" : "assistant", parts,
      ...writtenAt(timeOf(message.create_time), createdAt), model: words(metadata.model_slug) ?? words(chat.default_model_slug) ?? "ChatGPT",
    };
  });
  return {
    id, title: words(chat.title) ?? "", createdAt, updatedAt: timeOf(chat.update_time) ?? createdAt, archived: chat.is_archived === true || undefined,
    current: words(chat.current_node), nodes, files, documents,
  };
}

/** ChatGPT marks its sources with letters of no meaning elsewhere. A link stands for each where the export has one. */
function withoutMarks(text: string, metadata: Row): string {
  for (const { matched_text, alt } of rows(metadata.content_references)) {
    const mark = words(matched_text);
    if (mark) text = text.replaceAll(mark, typeof alt === "string" ? alt : "");
  }
  return text.replace(/\ue200[^\ue201]*\ue201/g, "").replace(/[\ue200-\ue206]/g, "");
}

function claude(chat: Row, { now, missing, newId }: ImportOptions): Exported | undefined {
  const id = words(chat.uuid);
  if (!id || !Array.isArray(chat.chat_messages)) return undefined;
  const createdAt = timeOf(chat.created_at) ?? now;
  let files = 0;
  let documents = 0;
  let before: string | undefined;
  const nodes = rows(chat.chat_messages).map((message): Node => {
    const parts: MessagePart[] = [];
    const content = rows(message.content);
    const attached = rows(message.attachments);
    for (const { file_name, file_type, file_size, extracted_content } of attached) {
      const text = words(extracted_content);
      if (text) parts.push({ type: "file", id: newId(), name: cleanName(words(file_name) ?? "text.txt"), mediaType: words(file_type) ?? "text/plain", size: Number(file_size) || utf8(text).length, text, extent: READ_ELSEWHERE });
    }
    const lost = [...rows(message.files), ...attached.filter(({ extracted_content }) => !words(extracted_content))];
    files += lost.length;
    parts.push(...textParts(lost.map(({ file_name }) => missing(words(file_name)))));
    for (const part of content) {
      const thought = part.type === "thinking" && words(part.thinking);
      if (thought) parts.push({ type: "reasoning", text: thought, ms: 0 });
      else if (part.type === "text") add(parts, textParts([words(part.text)]));
      else if (part.type === "tool_use" && part.name === "artifacts" && row(part.input).command === "create") documents += 1;
    }
    if (!content.length) add(parts, textParts([words(message.text)]));
    const messageId = words(message.uuid) ?? newId();
    // Older exports are one line of messages.
    const parent = "parent_message_uuid" in message ? words(message.parent_message_uuid) : before;
    before = messageId;
    return {
      id: messageId, parent, role: message.sender === "human" ? "user" : "assistant", parts,
      ...writtenAt(timeOf(message.created_at), createdAt), model: words(chat.model) ?? "Claude",
    };
  });
  return {
    id, title: words(chat.name) ?? "", createdAt, updatedAt: timeOf(chat.updated_at) ?? createdAt,
    current: words(chat.current_leaf_message_uuid) ?? before, nodes, files, documents,
  };
}

const textParts = (texts: readonly (string | undefined)[]): MessagePart[] => {
  const text = texts.filter(Boolean).join("\n\n");
  return text ? [{ type: "text", text }] : [];
};

/** Text after text goes on in the same part, as paragraphs. */
function add(parts: MessagePart[], more: readonly MessagePart[]) {
  for (const part of more) {
    const last = parts.at(-1);
    if (last?.type === "text" && part.type === "text") parts[parts.length - 1] = { type: "text", text: `${last.text}\n\n${part.text}` };
    else parts.push(part);
  }
}

/** Joins what one side said in several messages, as a reply with tools is, and keeps every version. */
function chatOf({ nodes, current, id, title, ...about }: Exported, source: ImportSource, { newId, now }: ImportOptions): Conversation | undefined {
  const known = new Set(nodes.map((node) => node.id));
  const children = new Map<string | undefined, Node[]>();
  for (const node of nodes) {
    const parent = node.parent && known.has(node.parent) ? node.parent : undefined;
    const siblings = children.get(parent);
    if (siblings) siblings.push(node);
    else children.set(parent, [node]);
  }
  const messages: Message[] = [];
  /** The message that holds each node. */
  const places = new Map<string, string>();
  /** `open` is the message before, which may still grow. */
  const next = (children.get(undefined) ?? []).map((node) => ({ node, parentId: null as string | null, open: undefined as { role: Message["role"]; parts: MessagePart[] } | undefined }));
  for (let step; (step = next.pop());) {
    const { node } = step;
    let { parentId, open } = step;
    // A chat begins with the user. A greeting before that has no place.
    if (node.parts.length && (parentId || node.role === "user")) {
      if (open?.role === node.role) add(open.parts, node.parts);
      else {
        const { role, createdAt, undated, parts, model } = node;
        const base = { id: newId(), parentId, createdAt, undated, parts };
        messages.push(role === "user" ? { role, ...base }
          : { role, imported: true, ...base, model, status: "done", responses: [], run: { id: newId(), cursor: 0, at: createdAt, state: "over" } });
        open = { role, parts };
        parentId = base.id;
      }
    }
    if (parentId) places.set(node.id, parentId);
    const after = children.get(node.id) ?? [];
    // From here on there are versions: each begins a message of its own.
    for (const child of after) next.push({ node: child, parentId, open: after.length === 1 ? open : undefined });
  }
  if (!messages.length) return undefined;
  messages.sort((a, b) => a.createdAt - b.createdAt);
  const chat: Conversation = {
    ...about, documents: undefined, id: newId(), title: title || cleanTitle(textOf(messages[0]!)) || source, imported: { from: source, id, at: now }, messages, chosen: {},
  };
  const shown = current && places.get(current);
  return shown ? reveal(chat, shown) : chat;
}
