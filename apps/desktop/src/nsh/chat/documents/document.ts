// The text of a document as pieces that are kept whole: pages, slides, sheets.
import type { Extent } from "../engine/types";

export interface DocumentText {
  unit: "page" | "slide" | "sheet" | "percent";
  /** The first pieces of the document, in order. */
  pieces: readonly string[];
  /** How many pieces the document has: more than `pieces` when reading ended early. */
  of: number;
}

export type Trouble = "password" | "damaged" | "unpacked" | "tooSlow" | "noText" | "oldOffice" | "phoneLimit" | "unloaded";

/** Why a document cannot be read. */
export class DocumentError extends Error {
  constructor(readonly trouble: Trouble) {
    super(`Document: ${trouble}`);
  }
}

interface PdfPages {
  /** The text of the first pages. Reading may end early: at `room`, or when it takes too long. */
  pages: string[];
  of: number;
}

export interface PdfOptions {
  /** Bytes of text after which no further page is needed. */
  room: number;
  signal: AbortSignal;
  onPage?: (read: number, of: number) => void;
}

/** Reads a PDF apart from the chat: it gets the file and nothing else. Rejects with a `DocumentError`. */
export type ReadPdf = (file: Uint8Array, options: PdfOptions) => Promise<PdfPages>;

const encoder = new TextEncoder();
/** Bytes the text takes in a stored message. */
export const sizeOf = (text: string) => encoder.encode(JSON.stringify(text)).length;

/**
 * PDFs often hold a Chinese character as the radical that looks like it, and
 * "fi" as one letter: a model reads the usual ones better. Full-width
 * punctuation is right as it is, so this is not NFKC for the whole text.
 */
const LOOKALIKES = /[\u2e9f\u2ef3\u2f00-\u2fdf\uf900-\ufaff\ufb00-\ufb06]|[\u{2f800}-\u{2fa1f}]/gu;

export const tidy = (text: string) => text
  .replace(LOOKALIKES, (letter) => letter.normalize("NFKC"))
  .replace(/\r\n?/g, "\n")
  // eslint-disable-next-line no-control-regex
  .replace(/[\0-\x08\x0b\x0c\x0e-\x1f\x7f\ufffe\uffff]/g, "")
  .split("\n").map((line) => line.trimEnd()).join("\n")
  .replace(/\n{3,}/g, "\n\n")
  .trim();

/** A piece under its number, so that a question about "page 3" finds it. */
export const numbered = (name: string, number: number, text: string) => text ? `[${name} ${number}]\n${text}` : `[${name} ${number}]`;

/** The pieces that fit into `room` bytes. If not even the first one does, as much of it as fits, up to a line's end. */
export function fit({ unit, pieces, of }: DocumentText, room: number): { text: string; extent?: Extent } {
  let used = 0;
  let read = 0;
  while (read < pieces.length && (used += sizeOf(pieces[read]!) + 4) <= room) read++;
  if (read || !pieces.length) return { text: pieces.slice(0, read).join("\n\n"), extent: unit === "percent" ? undefined : { unit, read, of } };
  const piece = pieces[0]!;
  const whole = pieces.reduce((total, { length }) => total + length, 0) * of / pieces.length;
  const text = cut(piece, room);
  return { text, extent: { unit: "percent", read: Math.max(1, Math.floor(text.length / whole * 100)), of: 100 } };
}

function cut(text: string, room: number): string {
  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (sizeOf(text.slice(0, middle)) <= room) low = middle;
    else high = middle - 1;
  }
  const line = text.lastIndexOf("\n", low);
  // A line that is most of the text, as in a file without line breaks, is cut in the middle, but not inside a character.
  return line > low / 2 ? text.slice(0, line) : text.slice(0, low).replace(/[\ud800-\udbff]$/, "");
}
