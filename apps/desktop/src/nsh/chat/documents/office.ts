// The text of Word, PowerPoint and Excel files: zipped XML (ECMA-376). This
// reads the text alone, in one small way for the three of them, with limits on
// everything a file can claim about itself.
import { DocumentError, type DocumentText, numbered, tidy } from "./document";
import { type CellValue, columnOf, placeOf, resultsOf } from "./formulas";
import { openZip } from "./zip";

/** All parts read from one file, unpacked. */
const MAX_UNPACKED = 64 * 1024 * 1024;
/** Text of one file. References let a small spreadsheet repeat a long text. */
const MAX_TEXT = 8 * 1024 * 1024;
/** The app draws and answers between the steps of reading, but nobody waits longer for a file. */
const TIME_LIMIT = 60_000;

export type OfficeKind = "docx" | "pptx" | "xlsx";

export async function readOffice(file: Uint8Array, kind: OfficeKind, signal: AbortSignal): Promise<DocumentText> {
  const document = await within(file, signal, { docx: word, pptx: slides, xlsx: sheets }[kind]);
  if (!document.pieces.some((piece) => piece)) throw new DocumentError("noText");
  return document;
}

export interface Sheet {
  name: string;
  hidden: boolean;
  /** What stands over the table in cells that are merged. */
  titles: string[];
  /** Its rows from the first column on, with what is in the cells. */
  rows: string[][];
  /** The file has more rows or columns. */
  cut: boolean;
  /** Some cells show their formula: no result was saved, and it is not one that is worked out here. */
  unsaved: boolean;
}

/** The sheets of a workbook to look at, as far as `most` goes. What a model reads of it is `readOffice`. */
export const readSheets = (file: Uint8Array, signal: AbortSignal, most: { rows: number }): Promise<Sheet[]> => within(file, signal, async (parts) => {
  const all: Sheet[] = [];
  for await (const { name, hidden, rows } of eachSheet(parts)) {
    const sheet: Sheet = { name: name ?? String(all.length + 1), hidden, titles: [], rows: [], cut: false, unsaved: false };
    all.push(sheet);
    const values = new Map<string, CellValue>();
    const open: { cells: string[]; column: number; place: string }[] = [];
    let isWhole = true;
    for await (const { number, cells, beyond, values: found, title } of rows) {
      if (!cells.some(Boolean) && !beyond.length) continue;
      if (sheet.rows.length === most.rows) { sheet.cut = true; isWhole = false; break; }
      const isTitle = title && !sheet.rows.length;
      for (const [column, value] of found) {
        const place = placeOf(column, number);
        values.set(place, value);
        if (typeof value !== "object") continue;
        if (isTitle) sheet.unsaved = true; else if (column <= cells.length) open.push({ cells, column, place });
      }
      if (isTitle) sheet.titles.push(cells.find(Boolean)!);
      else sheet.rows.push(cells);
      sheet.cut ||= beyond.length > 0;
    }
    // A sum over rows that were not read would be wrong.
    const result = resultsOf(isWhole ? values : new Map());
    for (const { cells, column, place } of open) {
      const shown = result(place);
      if (shown !== undefined) cells[column - 1] = shown; else sheet.unsaved = true;
    }
  }
  return all;
});

/** Reads with an end to the time, and says every trouble in the same words. */
async function within<T>(file: Uint8Array, signal: AbortSignal, read: (parts: Parts) => Promise<T>): Promise<T> {
  // An encrypted file is wrapped in the container of the formats before 2007.
  if (file[0] === 0xd0 && file[1] === 0xcf) throw new DocumentError("password");
  const deadline = Date.now() + TIME_LIMIT;
  const goOn = () => {
    signal.throwIfAborted();
    if (Date.now() > deadline) throw new DocumentError("tooSlow");
  };
  try {
    return await read(unzip(file, goOn));
  } catch (error) {
    signal.throwIfAborted();
    // An address that is none, for example.
    throw error instanceof DocumentError ? error : new DocumentError("damaged");
  }
}

/** The XML of a part, in batches. */
type Xml = AsyncIterable<Token[]> | readonly Token[][];

/** Reads a part of the file, or nothing when it has no such part. */
interface Parts {
  (path: string): Promise<Xml | undefined>;
  text(path: string): Promise<string | undefined>;
  goOn(): void;
}

/** The parts of a zip file as XML. `goOn` throws when the reading has to end. */
function unzip(file: Uint8Array, goOn: () => void): Parts {
  const zip = openZip(file, MAX_UNPACKED);
  const text = async (path: string) => {
    goOn();
    const bytes = await zip.read(path);
    return bytes && new TextDecoder().decode(bytes);
  };
  return Object.assign(async (path: string) => {
    const xml = await text(path);
    return xml === undefined ? undefined : tokens(xml, goOn);
  }, { text, goOn });
}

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
  // XML references denote individual Unicode scalar values, never UTF-16 halves.
  if (code >= 0xd800 && code <= 0xdfff) return "\ufffd";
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
  const pieces: string[] = [];
  let filled = false;
  for await (const { name, hidden, rows } of eachSheet(parts)) {
    const lines: string[] = [];
    let [formulas, unsaved] = [false, false];
    for await (const row of rows) {
      formulas ||= row.formulas;
      unsaved ||= row.unsaved;
      // So far to the right a cell says where it is: tabs would be too many, and fewer would put it below another title.
      lines.push([...row.cells, ...row.beyond.map(({ at, text }) => `[column ${at}] ${text}`)].join("\t"));
    }
    // The mark keeps the empty cells at the beginning.
    const text = tidy(`|\n${lines.join("\n")}`).slice(1).replace(/^\n+/, "");
    filled ||= Boolean(text);
    const notes = [hidden && "hidden", formulas && "formulas show their last saved result", unsaved && "a formula in brackets has no saved result"].filter(Boolean).join("; ");
    pieces.push(`[Sheet: ${name ?? pieces.length + 1}${notes && ` (${notes})`}]\n${text}`.trimEnd());
  }
  return { unit: "sheet", pieces: filled ? pieces : [], of: pieces.length };
}

/** The sheets with their rows. Those of one are read before the next is asked for. */
async function* eachSheet(parts: Parts): AsyncGenerator<{ name?: string; hidden: boolean; rows: AsyncIterable<Row> }> {
  const main = "xl/workbook.xml";
  const list = await parts(main);
  if (list === undefined) throw new DocumentError("damaged");
  const targets = await relations(parts, main);
  const at = (type: string) => [...targets.values()].find((target) => target.type.endsWith(`/${type}`))?.path ?? "";
  const shared = await sharedStrings(await parts(at("sharedStrings")) ?? []);
  const dates = await dateStyles(await parts(at("styles")) ?? []);
  const add = limited();
  let since1904 = false;
  for await (const batch of list) {
    for (const { kind, name, value } of batch) {
      if (kind !== "open") continue;
      if (name === "workbookPr") since1904 = /^(1|true)$/.test(attribute(value, "date1904") ?? "");
      const path = name === "sheet" ? targets.get(relation(value) ?? "")?.path : undefined;
      if (!path) continue;
      const xml = await parts.text(path) ?? "";
      yield {
        name: attribute(value, "name"), hidden: Boolean(attribute(value, "state")?.toLowerCase().includes("hidden")),
        rows: rowsOf(xml ? tokens(xml, parts.goOn) : [], { shared, dates, since1904, add }, mergedAcross(xml)),
      };
    }
  }
}

/** A cell is one place in one line. */
const inOneLine = (text: string) => text.replace(/\s+/g, " ");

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
      // Once here and not in each cell: thousands of cells may have the same long text.
      else if (name === "si") { if (kind === "close") strings.push(inOneLine(text)); text = ""; }
    }
  }
  return strings;
}

/** How a style shows a number: as a day, as a time of the day, or as a length of time that may be longer than one. */
type Dated = "day" | "time" | "length" | undefined;

/** Of a format in the file: letters in quotes, in brackets or after a backslash are shown as they are. */
function datedAs(format: string): Dated {
  const bare = format.replace(/"[^"]*"|[\\_*]./g, "").split(";", 1)[0]!;
  if (/\[(?:h+|m+|s+)\]/i.test(bare)) return "length";
  const letters = bare.replace(/\[[^[\]]*\]/g, "").replace(/general/gi, "");
  return /[dy]/i.test(letters) ? "day" : /[hs]/i.test(letters) ? "time" : /m/i.test(letters) ? "day" : undefined;
}

/** Of those that every spreadsheet has: ECMA-376 part 1, 18.8.30, with those of East Asia. */
const usuallyDated = (id: number): Dated => id === 46 ? "length" : id >= 18 && id <= 21 || id === 32 || id === 33 || id === 45 || id === 47 ? "time"
  : id >= 14 && id <= 22 || id >= 27 && id <= 36 || id >= 50 && id <= 58 ? "day" : undefined;

/** For each cell style, how it shows its number. */
async function dateStyles(xml: Xml): Promise<Dated[]> {
  const custom = new Map<number, Dated>();
  const styles: Dated[] = [];
  let used = false;
  for await (const batch of xml) {
    for (const { kind, name, value } of batch) {
      if (name === "cellXfs") used = kind === "open";
      if (kind !== "open") continue;
      const id = Number(attribute(value, "numFmtId"));
      if (name === "numFmt") custom.set(id, datedAs(attribute(value, "formatCode") ?? ""));
      else if (name === "xf" && used) styles.push(custom.has(id) ? custom.get(id) : usuallyDated(id));
    }
  }
  return styles;
}

interface Workbook {
  shared: readonly string[];
  dates: readonly Dated[];
  since1904: boolean;
  add: (text: string) => string;
}

/** The rows in which cells are merged from side to side. They are named after the rows. */
function mergedAcross(xml: string): ReadonlySet<number> {
  const rows = new Set<number>();
  for (const [, from, row, to] of xml.matchAll(/<(?:[\w.-]{1,40}:)?mergeCell\s[^>]{0,80}?ref="([A-Z]{1,3})(\d{1,7}):([A-Z]{1,3})\d{1,7}"/g)) if (from !== to) rows.add(Number(row));
  return rows;
}

interface Row {
  /** Counted from 1, as in the formulas. */
  number: number;
  /** Each at its column, up to the last one that has something. */
  cells: string[];
  /** Further to the right than `COLUMNS`, by their names in the sheet. */
  beyond: { at: string; text: string }[];
  /** What formulas make of its cells, by column. */
  values: [column: number, value: CellValue][];
  formulas: boolean;
  unsaved: boolean;
  /** It has one text alone, in cells that are merged. */
  title: boolean;
}

/** So many columns keep their places. */
export const COLUMNS = 100;

async function* rowsOf(xml: Xml, { shared, dates, since1904, add }: Workbook, merged: ReadonlySet<number>): AsyncGenerator<Row> {
  let number = 0;
  let row: Row | undefined;
  let column = 0;
  let type = "";
  let style = 0;
  let text = "";
  let formula = "";
  /** It belongs to other cells too, or is none that stands for itself. */
  let special = false;
  /** What the cell has: `f` a formula, `v` a value, even an empty one. */
  let has = { f: false, v: false };
  let reading: "text" | "formula" | undefined;
  let phonetic = false;
  /** Some programs, such as openpyxl, write formulas with an empty result. Only a text can be empty. */
  const isUnsaved = () => has.f && !(has.v && (text || type === "str"));
  const shown = () => {
    if (isUnsaved()) return `[=${inOneLine(formula).trim() || "…"}]`;
    if (type === "s") return shared[Number(text)] ?? "";
    if (type === "b") return text === "1" ? "TRUE" : "FALSE";
    const dated = type === "n" && text ? dates[style] : undefined;
    return dated ? date(Number(text), dated, since1904) : inOneLine(text);
  };
  const valueOf = (): CellValue | undefined => {
    if (isUnsaved()) return { formula: special || dates[style] ? "" : formula };
    if (type === "n") return text ? Number.isNaN(Number(text)) ? "unknown" : Number(text) : undefined;
    return ["s", "str", "inlineStr", "b"].includes(type) ? "text" : "unknown";
  };
  for await (const batch of xml) {
    const whole: Row[] = [];
    for (const { kind, name, value } of batch) {
      if (kind === "text") {
        if (reading === "formula") formula += decode(value);
        else if (reading && !phonetic) text += decode(value);
      } else if (name === "v" || name === "t") {
        reading = kind === "open" ? "text" : undefined;
        has.v = true;
      } else if (name === "f") {
        reading = kind === "open" ? "formula" : undefined;
        has.f = true;
        if (kind === "open") special = attribute(value, "t") !== undefined;
      } else if (name === "rPh") phonetic = kind === "open";
      else if (name === "row") {
        if (kind === "open") { column = 0; number = Number(attribute(value, "r")) || number + 1; row = { number, cells: [], beyond: [], values: [], formulas: false, unsaved: false, title: false }; }
        else if (row) { row.title = merged.has(number) && !row.beyond.length && row.cells.filter(Boolean).length === 1; whole.push(row); add("\n"); row = undefined; }
      } else if (name === "c" && kind === "open") {
        column = columnOf(/^[A-Z]{1,3}/.exec(attribute(value, "r") ?? "")?.[0]) || column + 1;
        type = attribute(value, "t") ?? "n";
        style = Number(attribute(value, "s") ?? 0);
        text = formula = "";
        has = { f: false, v: false };
        special = false;
      } else if (name === "c" && row) {
        const said = add(shown());
        row.formulas ||= has.f;
        row.unsaved ||= isUnsaved();
        const counts = valueOf();
        if (counts !== undefined) row.values.push([column, counts]);
        if (!said) continue;
        if (column > COLUMNS) { row.beyond.push({ at: nameOf(column), text: said }); continue; }
        // Empty ones count too, as each is a tab.
        if (column > row.cells.length) add("\t".repeat(column - row.cells.length));
        while (row.cells.length < column) row.cells.push("");
        row.cells[column - 1] = said;
      }
    }
    yield* whole;
  }
}

const nameOf = (column: number): string => column > 0 ? nameOf(Math.floor((column - 1) / 26)) + String.fromCharCode(65 + (column - 1) % 26) : "";

/** Days since the workbook's first day as a date, a time, or both. What a spreadsheet does not show as one stays a number. */
function date(days: number, dated: NonNullable<Dated>, since1904: boolean): string {
  if (!Number.isFinite(days) || days < 0 && dated !== "length") return String(days);
  const clock = (seconds: number) => [seconds / 3600, seconds / 60 % 60, seconds % 60].map((part) => String(Math.floor(part)).padStart(2, "0")).join(":");
  if (dated === "length") return `${days < 0 ? "-" : ""}${clock(Math.round(Math.abs(days) * 86_400))}`;
  // A time of the day is the same on every day.
  if (dated === "time" || days < 1 && !since1904) return clock(Math.round(days * 86_400) % 86_400);
  // The first spreadsheets took 1900 for a leap year, and all have kept its February 29.
  const shift = since1904 ? 1462 : days < 60 ? 1 : 0;
  const at = new Date(Math.round((days + shift - 25_569) * 86_400) * 1000);
  if (Number.isNaN(at.getTime())) return String(days);
  const [day, time] = at.toISOString().slice(0, 19).split("T") as [string, string];
  const named = !since1904 && days >= 60 && days < 61 ? "1900-02-29" : day;
  return Number.isInteger(days) ? named : `${named} ${time}`;
}
