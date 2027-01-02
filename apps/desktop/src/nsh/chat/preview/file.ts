// A file of a chat as what can be shown of it. The file may be hostile: it is judged by
// its bytes, everything has a limit, and nothing of it is run, loaded or sent.
import { extentOf } from "../AttachmentChip";
import { originalOf } from "../attachments";
import { languageOf } from "../code-language";
import { DocumentError, type Trouble } from "../documents/document";
import { COLUMNS, type OfficeKind, readOffice, readSheets } from "../documents/office";
import { attachmentsOf, isWholeFile } from "../engine/tree";
import type { Attachment, GivenFile, Message } from "../engine/types";
import { fits, isHeic, MAX_MEGAPIXELS, sidesOf, withoutMetadata } from "../image-metadata";
import { fromBase64, toBase64, utf8 } from "../service/bytes";
import { filesOf, savedAs } from "./FileCards";
import { type PreviewKind as AnyKind, tooLarge } from "./find";

/** The text of a page that a model read comes from a reply, and never from a file. */
type PreviewKind = Exclude<AnyKind, "reading">;

/** A file of a message, to be opened beside the chat. */
export interface FileItem {
  kind: "file";
  messageId: string;
  id: string;
  /** As it would be saved. */
  name: string;
  size: number;
  load: () => Promise<Uint8Array>;
  /** The chat has only the text that the model got, not the file. It says how much if that is not all. */
  extract?: string;
}

/** A file that a model gave. */
export const givenItem = (messageId: string, file: GivenFile, load: () => Promise<Uint8Array>): FileItem =>
  ({ kind: "file", messageId, id: file.blob!, name: savedAs(file), size: file.size, load });

/** What the user attached. Of most documents the chat has the text alone. */
export function fileOf(messageId: string, attachment: Attachment): FileItem {
  const { id, name } = attachment;
  if (attachment.type === "image") {
    const bytes = fromBase64(attachment.dataUrl.slice(attachment.dataUrl.indexOf(",") + 1));
    return { kind: "file", messageId, id, name, size: bytes.length, load: async () => bytes };
  }
  const text = utf8(attachment.text);
  const whole = originalOf(id) ?? (isWholeFile(attachment) ? text : undefined);
  return { kind: "file", messageId, id, name, size: attachment.size, load: async () => whole ?? text, extract: whole ? undefined : attachment.extent ? extentOf(attachment) : "" };
}

/** The files with this name in the chat as it is shown, oldest first: what the user attached, and what models made of it. Pictures do not count, as pasted ones all have one name. */
export const versionsOfFile = (messages: readonly Message[], name: string) => messages.flatMap((message): { message: Message; id: string; file: GivenFile | Attachment }[] => message.erased ? [] : [
  ...message.role === "user" ? attachmentsOf(message).flatMap((file) => file.type === "file" && file.name === name ? { message, id: file.id, file } : []) : [],
  ...filesOf(message).flatMap((file) => file.blob && savedAs(file) === name ? { message, id: file.blob, file } : []),
]);

export interface Table {
  name?: string;
  rows: readonly (readonly string[])[];
  hidden?: boolean;
  /** What stands over it. */
  titles?: readonly string[];
  /** There is more in the file. */
  cut: boolean;
  /** Some cells show a formula, as it has no result. */
  unsaved?: boolean;
}

export type FileContent =
  | { type: "pdf"; bytes: Uint8Array }
  | { type: "picture"; source: string; width: number; height: number }
  /** What the closed frame or the reader of Markdown shows, as of a reply. */
  | { type: PreviewKind; text: string }
  | { type: "table"; tables: readonly Table[]; /** The text it was read from, for a file that is text. */ text?: string }
  | { type: "text"; text: string; language?: string; /** Only the beginning. */ cut: boolean; /** Of a document that has a look of its own. */ of?: "word" | "slides" }
  /** Why it cannot be shown. */
  | { type: "none"; why: "unknown" | "large" | "empty" | Trouble };

/** No file of the computer is larger. */
export const MOST_BYTES = 10 * 1024 * 1024;
/** The view of a text is made at once. */
export const MOST_TEXT = 200_000;
const MOST_LINES = 5000;
export const MOST_ROWS = 5000;
export const MOST_COLUMNS = COLUMNS;
const MOST_IN_CELL = 500;
/** Of a table that is text. The app waits while it is read, and NSH's own engine ends what takes two seconds. */
const MOST_TABLE = 1_000_000;
/** And so many cells and lines, whether they show or not. */
const MOST_STEPS = 150_000;

const FRAMED: Readonly<Record<string, PreviewKind>> = { html: "page", htm: "page", xhtml: "page", svg: "drawing", mmd: "diagram", mermaid: "diagram", md: "document", markdown: "document" };
const SPREAD: Readonly<Record<string, string | undefined>> = { csv: undefined, tsv: "\t", tab: "\t" };

export const endingOf = (name: string) => /\.([^.]+)$/.exec(name)?.[1]?.toLowerCase() ?? "";

const has = <T extends object>(all: T, key: string): key is string & keyof T => Object.hasOwn(all, key);

/** The beginning up to a line's end, if it is longer than can be shown. */
export function beginning(text: string): { text: string; cut: boolean } {
  let end = Math.min(text.length, MOST_TEXT);
  for (let at = -1, lines = 0; (at = text.indexOf("\n", at + 1)) >= 0 && at < end;) if (++lines === MOST_LINES) end = at;
  if (end === text.length) return { text, cut: false };
  const line = text.lastIndexOf("\n", end);
  return { text: line > end / 2 ? text.slice(0, line) : text.slice(0, end).replace(/[\ud800-\udbff]$/, ""), cut: true };
}

/** `undefined` for anything but text. */
function textIn(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/** What stands between the cells: what the first line has most of, outside of quotes. */
function separatorOf(text: string): string {
  const counts = new Map([[",", 0], [";", 0], ["\t", 0], ["|", 0]]);
  for (let at = 0, quoted = false; at < text.length && at < 10_000; at++) {
    const letter = text[at]!;
    if (letter === '"') quoted = !quoted;
    else if (quoted) continue;
    else if (letter === "\n") break;
    else if (counts.has(letter)) counts.set(letter, counts.get(letter)! + 1);
  }
  return [...counts].reduce((most, next) => next[1] > most[1] ? next : most)[0];
}

const isLong = (cell: string) => cell.length > MOST_IN_CELL;
const shortened = (cell: string) => isLong(cell) ? `${cell.slice(0, MOST_IN_CELL)}…` : cell;

/** Rows of cells (RFC 4180). It reads forward once, and no further than can be shown. */
export function readTable(whole: string, separator = separatorOf(whole)): Table {
  const text = whole.slice(0, MOST_TABLE);
  const rows: string[][] = [];
  const quoted = /"([^"]*(?:""[^"]*)*)"?/y;
  const toEnd = new RegExp(`[^\\n${separator === "\t" ? "\\t" : `\\${separator}`}]*`, "y");
  let row: string[] = [];
  let cut = text.length < whole.length;
  for (let at = 0, steps = 0; at <= text.length; at++) {
    if (++steps > MOST_STEPS) return { rows: row.length ? [...rows, row] : rows, cut: true };
    // An empty line is no row.
    if (!row.length && text[at] === "\n") continue;
    let cell = "";
    if (text[at] === '"') {
      // Up to the quote that is not doubled.
      quoted.lastIndex = at;
      cell = quoted.exec(text)![1]!;
      at = quoted.lastIndex;
    }
    toEnd.lastIndex = at;
    const rest = toEnd.exec(text)![0];
    at += rest.length;
    if (row.length < MOST_COLUMNS) {
      // Without the spaces first: what is left out counts only if it is something.
      cell = (cell.replaceAll('""', '"') + rest).replace(/\s+/g, " ").trim();
      cut ||= isLong(cell);
      row.push(shortened(cell));
    } else cut = true;
    if (at < text.length && text[at] !== "\n") continue;
    if (row.length > 1 || row[0]) {
      if (rows.length === MOST_ROWS) return { rows, cut: true };
      rows.push(row);
    }
    row = [];
  }
  return { rows, cut };
}

function pictureIn(bytes: Uint8Array): FileContent | undefined {
  const picture = withoutMetadata(bytes);
  if (!picture) return undefined;
  const [width, height] = sidesOf(picture);
  // A small file can hold a picture that takes all memory.
  if (width * height > MAX_MEGAPIXELS * 1e6 || !fits(picture)) return { type: "none", why: "large" };
  return { type: "picture", source: `data:${picture.type};base64,${toBase64(picture.bytes)}`, width, height };
}

async function officeOf(bytes: Uint8Array, kind: OfficeKind, signal: AbortSignal): Promise<FileContent> {
  if (kind === "xlsx") {
    const tables = (await readSheets(bytes, signal, { rows: MOST_ROWS })).map(({ rows, cut, ...sheet }): Table =>
      ({ ...sheet, cut: cut || rows.some((row) => row.some(isLong)), rows: rows.map((row) => row.map(shortened)) }));
    return tables.some(({ rows, titles }) => rows.length || titles?.length) ? { type: "table", tables } : { type: "none", why: "noText" };
  }
  const { pieces } = await readOffice(bytes, kind, signal);
  return { type: "text", ...beginning(pieces.join("\n\n")), of: kind === "docx" ? "word" : "slides" };
}

/** What to show of a file. It takes no longer than its limits allow, and never rejects but when it is stopped. */
export async function contentOf({ name, extract }: Pick<FileItem, "name" | "extract">, bytes: Uint8Array, signal: AbortSignal): Promise<FileContent> {
  if (!bytes.length) return { type: "none", why: "empty" };
  if (bytes.length > MOST_BYTES) return { type: "none", why: "large" };
  const ending = endingOf(name);
  if (extract === undefined) {
    try {
      const start = String.fromCharCode(...bytes.subarray(0, 1024));
      if (start.startsWith("%PDF-") || (ending === "pdf" && start.includes("%PDF-"))) return { type: "pdf", bytes };
      if (isHeic(bytes)) return { type: "none", why: "unknown" };
      const picture = pictureIn(bytes);
      if (picture) return picture;
      if (ending === "docx" || ending === "pptx" || ending === "xlsx") return await officeOf(bytes, ending, signal);
    } catch (error) {
      signal.throwIfAborted();
      return { type: "none", why: error instanceof DocumentError ? error.trouble : "damaged" };
    }
  }
  const text = textIn(bytes);
  if (text === undefined) return { type: "none", why: "unknown" };
  if (!text.trim()) return { type: "none", why: "empty" };
  if (extract !== undefined) return { type: "text", ...beginning(text) };
  if (has(FRAMED, ending) && !tooLarge({ kind: FRAMED[ending]!, source: text })) return { type: FRAMED[ending]!, text };
  if (has(SPREAD, ending)) return { type: "table", tables: [readTable(text, SPREAD[ending])], text };
  return { type: "text", ...beginning(text), language: languageOf(ending) ?? languageOf(name) };
}
