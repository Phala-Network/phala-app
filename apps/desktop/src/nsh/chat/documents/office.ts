// The text of Word, PowerPoint and Excel files: zipped XML (ECMA-376). This
// reads the text alone, in one small way for the three of them, with limits on
// everything a file can claim about itself.
import { inflateRaw } from "zlib";
import { DocumentError, type DocumentText, numbered, tidy } from "./document";

const MAX_ENTRIES = 10_000;
/** All parts read from one file, unpacked. */
const MAX_UNPACKED = 64 * 1024 * 1024;
/** Text of one file. References let a small spreadsheet repeat a long text. */
const MAX_TEXT = 8 * 1024 * 1024;
/** The app draws and answers between the steps of reading, but nobody waits longer for a file. */
const TIME_LIMIT = 60_000;

export type OfficeKind = "docx" | "pptx" | "xlsx";

export async function readOffice(file: Uint8Array, kind: OfficeKind, signal: AbortSignal): Promise<DocumentText> {
  // An encrypted file is wrapped in the container of the formats before 2007.
  if (file[0] === 0xd0 && file[1] === 0xcf) throw new DocumentError("password");
  const deadline = Date.now() + TIME_LIMIT;
  const goOn = () => {
    signal.throwIfAborted();
    if (Date.now() > deadline) throw new DocumentError("tooSlow");
  };
  try {
    const document = await { docx: word, pptx: slides, xlsx: sheets }[kind](unzip(file, goOn));
    if (!document.pieces.some((piece) => piece)) throw new DocumentError("noText");
    return document;
  } catch (error) {
    signal.throwIfAborted();
    // An address that is none, for example.
    throw error instanceof DocumentError ? error : new DocumentError("damaged");
  }
}

/** The XML of a part, in batches. */
type Xml = AsyncIterable<Token[]> | readonly Token[][];

/** Reads a part of the file, or nothing when it has no such part. */
type Parts = (path: string) => Promise<Xml | undefined>;

/** `goOn` throws when the reading has to end. */
function unzip(file: Uint8Array, goOn: () => void): Parts {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const entries = new Map<string, { method: number; packed: number; at: number }>();
  try {
    let end = file.length - 22;
    while (view.getUint32(end, true) !== 0x06054b50) if (--end < file.length - 22 - 0xffff) throw new RangeError();
    const count = view.getUint16(end + 10, true);
    if (count > MAX_ENTRIES) throw new DocumentError("unpacked");
    let at = view.getUint32(end + 16, true);
    for (let index = 0; index < count; index++) {
      if (view.getUint32(at, true) !== 0x02014b50) throw new RangeError();
      const name = view.getUint16(at + 28, true);
      entries.set(new TextDecoder().decode(file.subarray(at + 46, at + 46 + name)), {
        method: view.getUint16(at + 10, true), packed: view.getUint32(at + 20, true), at: view.getUint32(at + 42, true),
      });
      at += 46 + name + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
    }
  } catch (error) {
    throw error instanceof DocumentError ? error : new DocumentError("damaged");
  }
  let left = MAX_UNPACKED;
  return async (path) => {
    goOn();
    const entry = entries.get(path);
    if (!entry) return undefined;
    if (left <= 0) throw new DocumentError("unpacked");
    let bytes: Uint8Array;
    try {
      const start = entry.at + 30 + view.getUint16(entry.at + 26, true) + view.getUint16(entry.at + 28, true);
      const packed = file.subarray(start, start + entry.packed);
      bytes = entry.method === 0 ? packed : await inflate(packed, left);
    } catch (error) {
      throw new DocumentError(error instanceof RangeError && /length|large|limit|buffer/i.test(error.message) ? "unpacked" : "damaged");
    }
    left -= bytes.length;
    if (left < 0) throw new DocumentError("unpacked");
    return tokens(new TextDecoder().decode(bytes), goOn);
  };
}

const inflate = (packed: Uint8Array, maxOutputLength: number) => new Promise<Uint8Array>((resolve, reject) =>
  inflateRaw(packed, { maxOutputLength }, (error, bytes) => error ? reject(error) : resolve(bytes)));

/** One tag or one run of text. `name` has no prefix: writers choose their own. */
interface Token {
  kind: "open" | "close" | "text";
  name: string;
  /** The tag's attributes, or the text. */
  value: string;
}

/** Enough XML for these files. A document type, where entities could grow, is passed over like any other unknown tag. */
async function* tokens(xml: string, goOn: () => void): AsyncGenerator<Token[]> {
  // No part of it looks past the next "<", and a name is whole or none, so that
  // a broken file takes no longer than a good one.
  const pattern = /<(\/?)(?:[\w.-]+:)?([\w.-]+)(?![\w.-])((?:[^<>"']|"[^"<]*"|'[^'<]*')*?)(\/?)>|<!--|([^<]+)/g;
  let batch: Token[] = [];
  for (let match; (match = pattern.exec(xml));) {
    const [all, slash, name, attributes, empty, text] = match;
    if (all === "<!--") {
      const end = xml.indexOf("-->", pattern.lastIndex);
      if (end < 0) break;
      pattern.lastIndex = end + 3;
      continue;
    }
    if (text !== undefined) batch.push({ kind: "text", name: "", value: text });
    else if (name) {
      if (!slash) batch.push({ kind: "open", name, value: attributes! });
      if (slash || empty) batch.push({ kind: "close", name, value: "" });
    }
    if (batch.length < 5000) continue;
    yield batch;
    batch = [];
    // The page stays alive while a long part is read.
    await new Promise((resolve) => setTimeout(resolve));
    goOn();
  }
  yield batch;
}

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
const decode = (text: string) => text.includes("&") ? text.replace(/&(?:#x([\da-f]{1,6})|#(\d{1,7})|(\w+));/gi, (all, hex?: string, decimal?: string, name?: string) => {
  if (name) return ENTITIES[name] ?? all;
  const code = hex ? parseInt(hex, 16) : Number(decimal);
  return code <= 0x10ffff ? String.fromCodePoint(code) : "";
}) : text;
/** `name` may have a prefix, as in `r:id`: without one, it is the attribute that has none. */
const attribute = (attributes: string, name: string) => {
  const found = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attributes);
  return found ? decode(found[1] ?? found[2]!) : undefined;
};
/** The relationship id: its prefix is `r` in practice, but any is allowed. */
const relation = (attributes: string) => attribute(attributes, "[\\w.-]+:id");

function limited() {
  let size = 0;
  return (text: string) => {
    if ((size += text.length) > MAX_TEXT) throw new DocumentError("unpacked");
    return text;
  };
}

/** The text of a Word or drawing part. Their paragraphs, breaks and tables have the same names. */
async function prose(xml: Xml, add: (text: string) => string): Promise<string> {
  const lines: string[] = [];
  let line = "";
  let reading = false;
  let cells = 0;
  /** A paragraph ended inside a cell, which stays one place in one line. */
  let gap = false;
  /** Inside a shape's older copy of the same text, for programs that cannot draw it, or a slide's own number. */
  let skipped = 0;
  for await (const batch of xml) {
    for (const { kind, name, value } of batch) {
      if (name === "Fallback" || name === "fld") skipped += kind === "open" ? 1 : -1;
      if (skipped) continue;
      if (kind === "text") { if (reading) { line += add(`${gap ? " " : ""}${decode(value)}`); gap = false; } }
      else if (name === "t") reading = kind === "open";
      else if (name === "tc") { cells += kind === "open" ? 1 : -1; gap = false; if (kind === "close") line += add("\t"); }
      else if (kind === "open" ? name === "br" || name === "cr" : name === "p" || name === "tr") {
        // A row of a table is one line.
        if (cells) gap = true;
        else { lines.push(line); line = ""; }
      } else if (kind === "open" && name === "tab") line += "\t";
    }
  }
  return tidy([...lines, line].join("\n"));
}

async function word(parts: Parts): Promise<DocumentText> {
  const body = await parts("word/document.xml");
  if (body === undefined) throw new DocumentError("damaged");
  const add = limited();
  const notes = await parts("word/footnotes.xml");
  const pieces = [await prose(body, add), notes ? await prose(notes, add) : ""].filter(Boolean);
  // Word has no pages until it lays the text out.
  return { unit: "percent", pieces: [pieces.join("\n\n")], of: 1 };
}

/** The parts a part refers to, by relationship id. */
async function relations(parts: Parts, path: string): Promise<Map<string, { type: string; path: string }>> {
  const slash = path.lastIndexOf("/") + 1;
  const found = new Map<string, { type: string; path: string }>();
  for await (const batch of await parts(`${path.slice(0, slash)}_rels/${path.slice(slash)}.rels`) ?? []) {
    for (const { kind, name, value } of batch) {
      const target = kind === "open" && name === "Relationship" ? attribute(value, "Target") : undefined;
      if (target) found.set(attribute(value, "Id") ?? "", { type: attribute(value, "Type") ?? "", path: new URL(target, `zip:///${path}`).pathname.slice(1) });
    }
  }
  return found;
}

async function slides(parts: Parts): Promise<DocumentText> {
  const main = "ppt/presentation.xml";
  const list = await parts(main);
  if (list === undefined) throw new DocumentError("damaged");
  const targets = await relations(parts, main);
  const add = limited();
  const pieces: string[] = [];
  for await (const batch of list) {
    for (const { kind, name, value } of batch) {
      const path = kind === "open" && name === "sldId" ? targets.get(relation(value) ?? "")?.path : undefined;
      if (!path) continue;
      const text = await prose(await parts(path) ?? [], add);
      const notes = [...(await relations(parts, path)).values()].find(({ type }) => type.endsWith("/notesSlide"));
      const spoken = notes ? await prose(await parts(notes.path) ?? [], add) : "";
      pieces.push(numbered("Slide", pieces.length + 1, [text, spoken && `Notes: ${spoken}`].filter(Boolean).join("\n\n")));
    }
  }
  return { unit: "slide", pieces: pieces.some((piece) => piece.includes("\n")) ? pieces : [], of: pieces.length };
}

async function sheets(parts: Parts): Promise<DocumentText> {
  const main = "xl/workbook.xml";
  const list = await parts(main);
  if (list === undefined) throw new DocumentError("damaged");
  const targets = await relations(parts, main);
  const at = (type: string) => [...targets.values()].find((target) => target.type.endsWith(`/${type}`))?.path ?? "";
  const shared = await sharedStrings(await parts(at("sharedStrings")) ?? []);
  const dates = await dateStyles(await parts(at("styles")) ?? []);
  const add = limited();
  const pieces: string[] = [];
  let since1904 = false;
  let filled = false;
  for await (const batch of list) {
    for (const { kind, name, value } of batch) {
      if (kind !== "open") continue;
      if (name === "workbookPr") since1904 = /^(1|true)$/.test(attribute(value, "date1904") ?? "");
      const path = name === "sheet" ? targets.get(relation(value) ?? "")?.path : undefined;
      if (!path) continue;
      const rows = tidy(await cells(await parts(path) ?? [], { shared, dates, since1904, add }));
      filled ||= Boolean(rows);
      const hidden = attribute(value, "state")?.toLowerCase().includes("hidden") ? " (hidden)" : "";
      pieces.push(`[Sheet: ${attribute(value, "name") ?? pieces.length + 1}${hidden}]\n${rows}`.trimEnd());
    }
  }
  return { unit: "sheet", pieces: filled ? pieces : [], of: pieces.length };
}

async function sharedStrings(xml: Xml): Promise<string[]> {
  const strings: string[] = [];
  let text = "";
  let reading = false;
  /** How a Japanese word is read, which is not in the cell. */
  let phonetic = false;
  for await (const batch of xml) {
    for (const { kind, name, value } of batch) {
      if (kind === "text") { if (reading && !phonetic) text += decode(value); }
      else if (name === "t") reading = kind === "open";
      else if (name === "rPh") phonetic = kind === "open";
      else if (name === "si") { if (kind === "close") strings.push(text); text = ""; }
    }
  }
  return strings;
}

/** For each cell style, whether it shows its number as a date. */
async function dateStyles(xml: Xml): Promise<boolean[]> {
  const custom = new Map<number, boolean>();
  const styles: boolean[] = [];
  let used = false;
  for await (const batch of xml) {
    for (const { kind, name, value } of batch) {
      if (name === "cellXfs") used = kind === "open";
      if (kind !== "open") continue;
      const id = Number(attribute(value, "numFmtId"));
      // Letters in quotes, in brackets or after a backslash are shown as they are.
      if (name === "numFmt") custom.set(id, /[dmyhs]/i.test((attribute(value, "formatCode") ?? "").replace(/"[^"]*"|\[[^\]]*\]|[\\_*]./g, "").replace(/general/gi, "")));
      // The dates among the formats that every spreadsheet has: ECMA-376 part 1, 18.8.30, with those of East Asia.
      else if (name === "xf" && used) styles.push(custom.get(id) ?? (id >= 14 && id <= 22 || id >= 27 && id <= 36 || id >= 45 && id <= 47 || id >= 50 && id <= 58));
    }
  }
  return styles;
}

interface Workbook {
  shared: readonly string[];
  dates: readonly boolean[];
  since1904: boolean;
  add: (text: string) => string;
}

/** The rows as lines, their cells between tabs. */
async function cells(xml: Xml, { shared, dates, since1904, add }: Workbook): Promise<string> {
  let out = "";
  let column = 0;
  let type = "";
  let style = 0;
  let text = "";
  let reading = false;
  let phonetic = false;
  for await (const batch of xml) {
    for (const { kind, name, value } of batch) {
      if (kind === "text") { if (reading && !phonetic) text += decode(value); }
      else if (name === "v" || name === "t") reading = kind === "open";
      else if (name === "rPh") phonetic = kind === "open";
      else if (name === "row") { if (kind === "open") column = 0; else out += "\n"; }
      else if (name === "c" && kind === "open") {
        const next = columnOf(attribute(value, "r")) || column + 1;
        // One cell far to the right is no reason for thousands of tabs.
        out += add("\t".repeat(Math.min(Math.max(next - Math.max(column, 1), 0), 64)));
        column = next;
        type = attribute(value, "t") ?? "n";
        style = Number(attribute(value, "s") ?? 0);
        text = "";
      } else if (name === "c") {
        const shown = type === "s" ? shared[Number(text)] ?? "" : type === "b" ? (text === "1" ? "TRUE" : "FALSE")
          : type === "n" && text && dates[style] ? date(Number(text), since1904) : text;
        // A cell is one place in one line.
        out += add(shown.replace(/\s+/g, " "));
      }
    }
  }
  return out;
}

const columnOf = (reference = "") => {
  let column = 0;
  for (const letter of /^[A-Z]{1,3}/.exec(reference)?.[0] ?? "") column = column * 26 + letter.charCodeAt(0) - 64;
  return column;
};

/** Days since the workbook's first day as a date, a time, or both. */
function date(days: number, since1904: boolean): string {
  const at = new Date(Math.round((days + (since1904 ? 1462 : 0) - 25_569) * 86_400) * 1000);
  if (Number.isNaN(at.getTime())) return String(days);
  const [day, time] = at.toISOString().slice(0, 19).split("T") as [string, string];
  return days < 1 ? time : Number.isInteger(days) ? day : `${day} ${time}`;
}
