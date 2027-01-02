// Ranges and matching lines share the same extraction and coordinates.
import { decodeText } from "../attachments";
import { fit, sizeOf, tidy, type ReadPdf } from "../documents/document";
import { readOffice } from "../documents/office";
import { toHex } from "../service/bytes";

const MAX_TEXT = 16 * 1024 * 1024;
const DEFAULT = 8 * 1024;
const MAX_RESULT = 32 * 1024;

async function pause(check: () => void) {
  await new Promise((resolve) => setTimeout(resolve));
  check();
}

interface Section { title: string; text: string; count: number }
interface Document {
  unit?: "page" | "sheet";
  sections: Section[];
  lines: number;
  size: number;
  digest: string;
}

async function extract(path: string, bytes: Uint8Array, signal: AbortSignal, readPdf?: ReadPdf) {
  const ext = path.split(".").at(-1)?.toLowerCase();
  if (ext === "pdf") {
    if (!readPdf) throw new Error("PDF reader unavailable");
    const { pages, of } = await readPdf(bytes, { room: MAX_TEXT, signal });
    if (pages.length !== of) throw new Error("Incomplete PDF");
    return pages.map(tidy);
  }
  if (ext === "docx" || ext === "xlsx") return (await readOffice(bytes, ext, signal)).pieces;
  const text = decodeText(bytes);
  if (text === undefined) throw new Error("Invalid text");
  return [text.replace(/\r\n?/g, "\n").replace(/\n$/, "")];
}

/** A changed file that can no longer be extracted invalidates earlier parts too. */
export class ChangedDocument extends Error {}

/** A fresh native read checks access and content before any reuse. */
export function documentCache(readPdf?: ReadPdf) {
  const entries = new Map<string, Document>();
  let size = 0;
  const drop = (key: string, doc: Document) => {
    if (entries.delete(key)) size -= doc.size;
  };
  const clear = (run?: string) => {
    for (const [key, doc] of entries) if (!run || key.startsWith(run + "/")) drop(key, doc);
  };
  const get = async (run: string, key: string, path: string, bytes: Uint8Array, signal: AbortSignal, previousDigest?: string, check = () => signal.throwIfAborted()) => {
    const id = run + "/" + key;
    const content = bytes.buffer instanceof ArrayBuffer ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length) : bytes.slice();
    const digest = toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", content)));
    check();
    const old = entries.get(id);
    if (old?.digest === digest) return old;
    const pieces = await extract(path, bytes, signal, readPdf).catch((error) => {
      if (previousDigest && previousDigest !== digest) throw new ChangedDocument();
      throw error;
    });
    check();
    const unit = /\.pdf$/i.test(path) ? "page" : /\.xlsx$/i.test(path) ? "sheet" : undefined;
    const doc: Document = { unit, sections: [], lines: 0, size: 0, digest };
    for (const piece of pieces) {
      const title = unit === "sheet" ? piece.split("\n", 1)[0] ?? "" : "";
      const text = title ? piece.slice(title.length + 1) : piece;
      let count = 1;
      for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) {
        if (++count % 65_536 === 0) await pause(check);
      }
      doc.sections.push({ text, title, count });
      doc.lines += count;
      doc.size += piece.length * 2 + 128;
    }
    if (!doc.lines) throw new Error("Empty document");
    const previous = entries.get(id);
    if (previous) drop(id, previous);
    if (doc.size <= MAX_TEXT * 2) {
      for (const [key, entry] of entries) {
        if (size + doc.size <= MAX_TEXT * 2 && entries.size < 64) break;
        drop(key, entry);
      }
      entries.set(id, doc);
      size += doc.size;
    }
    return doc;
  };
  return { clear, get };
}

const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
const location = (doc: Document, section: number, start: number, column = 1) =>
  ({ ...(doc.unit && { [doc.unit]: section }), start, ...(column > 1 && { column }) });

// Avoid allocating millions of strings for a file of short lines.
function* lines(doc: Document, first = 1, start = 1) {
  for (let section = first; section <= doc.sections.length; section++) {
    const part = doc.sections[section - 1];
    if (!part) return;
    let at = 0;
    for (let line = 1; line <= part.count; line++) {
      const end = line === part.count ? part.text.length : part.text.indexOf("\n", at);
      if (section > first || line >= start) yield { section, line, text: part.text.slice(at, end), part };
      at = end + 1;
    }
  }
}

// Convert between Unicode columns and JavaScript string indices.
function atColumn(text: string, column: number) {
  let at = 0;
  for (let i = 1; i < column; i++) {
    const point = text.codePointAt(at);
    if (point === undefined) return -1;
    at += point > 0xffff ? 2 : 1;
  }
  return at;
}

function characters(text: string) {
  let total = 0;
  for (let at = 0; at < text.length; total++) at += Number(text.codePointAt(at)) > 0xffff ? 2 : 1;
  return total;
}

const short = (text: string, room: number) => fit({
  unit: "percent", pieces: [text.slice(0, room).replace(/[\ud800-\udbff]$/, "")], of: 1,
}, room).text;

export function range(doc: Document, input: Record<string, unknown>, changed: boolean): string | undefined {
  const { start = 1, length = Number.MAX_SAFE_INTEGER, column = 1, page, sheet } = input;
  if ((page !== undefined && doc.unit !== "page") || (sheet !== undefined && doc.unit !== "sheet")) return;
  const first = doc.unit && input[doc.unit] !== undefined ? input[doc.unit] : 1;
  if (!positive(first) || !positive(start) || !positive(length) || !positive(column)) return;
  const section = doc.sections[first - 1];
  if (!section || start > section.count) return;
  let room = (input.length === undefined ? DEFAULT : MAX_RESULT) - 512;
  const shown: string[] = [];
  let next: ReturnType<typeof location> | undefined;
  let part = 0;
  for (const { section, line, text, part: piece } of lines(doc, first, start)) {
    const from = shown.length ? 1 : column;
    const at = atColumn(text, from);
    if (at < 0 || (at && at === text.length)) return;
    const heading = doc.unit && section !== part ? "[" + doc.unit + " " + section + " of " + doc.sections.length + ", " + piece.count + " lines] " + short(piece.title, 256) + "\n" : "";
    const label = heading + line + (from > 1 ? ":" + from : "") + " | ";
    if (shown.length === length || room < sizeOf(label) + 16) {
      next = location(doc, section, line);
      break;
    }
    part = section;
    const slice = short(text.slice(at), room - sizeOf(label) - 4);
    const cut = at + slice.length < text.length;
    const position = cut || from > 1 ? "[Characters " + from + "–" + (from + characters(slice) - 1) + " of " + characters(text) + "] " : "";
    shown.push(position + label + slice);
    room -= sizeOf(label + slice) + 2;
    if (cut) {
      next = location(doc, section, line, from + characters(slice));
      break;
    }
  }
  const warning = changed ? "[File changed since the previous read. Read earlier parts again.]\n" : "";
  const total = doc.lines + " lines" + (doc.unit ? " in " + doc.sections.length + " " + doc.unit + "s" : "");
  const more = next ? " Continue folder_read on the same path with " + JSON.stringify(next) + "." : " End of document.";
  const partial = next || first > 1 || start > 1 || column > 1;
  return warning + "[" + (partial ? "Partial. " : "") + "Showing " + shown.length + " of " + total + "." + more + "]\n" + shown.join("\n");
}

/** One hit per matching line, with a bounded excerpt around the first match. */
export function textSearch(query: string, skip: number) {
  const pattern = new RegExp(query.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&"), "iu");
  const hits: string[] = [];
  let room = DEFAULT - 256;
  let matched = 0;
  const add = async (path: string, doc: Document, check: () => void) => {
    const slice = 16 * 1024;
    let left = slice;
    for (const { section, line, text } of lines(doc)) {
      // Yield after at most 4096 empty lines or 16 KiB of ASCII, even in one line.
      left -= 4;
      let column = 1;
      let at = 0;
      let match: RegExpExecArray | null;
      do {
        if (left <= 0) { await pause(check); left = slice; }
        let to = Math.min(text.length, at + left);
        if (/[\udc00-\udfff]/.test(text.charAt(to))) to++;
        left -= to - at;
        // Look ahead for a match straddling two slices. Count columns as we go.
        match = pattern.exec(text.slice(at, to + query.length - 1));
        if (match || to === text.length) break;
        column += characters(text.slice(at, to));
        at = to;
      } while (at < text.length);
      if (!match || ++matched <= skip) continue;
      const index = at + match.index;
      column += characters(text.slice(at, index));
      const from = Math.max(0, index - 60);
      const end = index + match[0].length + 100;
      const snippet = text.slice(from, end).replace(/^[\udc00-\udfff]|[\ud800-\udbff]$/g, "");
      const hit = path + " " + JSON.stringify(location(doc, section, line, column)) + " | " + (from ? "…" : "") + snippet + (end < text.length ? "…" : "");
      if (hits.length >= 50 || sizeOf(hit) + 2 > room) return false;
      room -= sizeOf(hit) + 2;
      hits.push(hit);
    }
    return true;
  };
  const result = (partial: boolean) => {
    const more = matched > skip + hits.length;
    return [hits.join("\n") || "No matching lines shown.", more && "[More matching lines. Repeat folder_search with offset " + (skip + hits.length) + ".]", partial && "[Partial search. Some files could not be checked.]"].filter(Boolean).join("\n");
  };
  return { add, result };
}
