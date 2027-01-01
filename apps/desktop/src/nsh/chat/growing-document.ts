// A reply's Markdown while it is written: read anew only where it can still change, its newest words coming in softly.
import { type TextViewBlock, type TextViewDocument, type TextViewInline, TextView } from "nsh/base";
import type { LiveText } from "./engine/live-text";
import type { Source } from "./engine/types";
import { viewMarkdown } from "./markdown-document";

/** How long a new word takes to come in. */
export const FADE = 180;
/** A finished piece has at least so many letters: what is before the last one costs nothing, but each view does a little while the page scrolls. */
const PIECE = 1500;
/** More than this is not read anew in each frame. */
const LONG = 10_000;

export interface Piece { document: TextViewDocument; from: number }

export interface Grown {
  /** The text in pieces, each with the letters before it. All but the last stay as they are. */
  pieces: readonly Piece[];
  /** All letters. */
  letters: number;
}

/** Whether two parts of documents are the same. */
function same(one: unknown, other: unknown): boolean {
  if (one === other) return true;
  if (typeof one !== "object" || typeof other !== "object" || !one || !other) return false;
  const [names, others] = [Object.keys(one), Object.keys(other)];
  return names.length === others.length && names.every((name) => same((one as Record<string, unknown>)[name], (other as Record<string, unknown>)[name]));
}

/**
 * Reads a growing text in pieces. What is finished is read once and keeps a view of its
 * own, as the memoized blocks of Streamdown (Apache-2.0) do, so that it stays as it is on
 * the page and costs nothing more. Both give nothing for a text that is not in pieces.
 */
export function growingDocument(least = PIECE) {
  let read = "";
  let pieces: readonly Piece[] = [];
  let letters = 0;
  let cited: readonly Source[] = [];
  let now: Grown | undefined;
  /** It is too long to be read anew in each frame, and cannot be taken apart. */
  let beyond = false;
  const parse = (text: string, streaming: boolean) => TextView.parse(viewMarkdown(text, cited), { streaming });
  return {
    /** While it is written. */
    grow({ shown, settled }: LiveText, sources: readonly Source[] = []): Grown | undefined {
      // The list is another one each time the reply changes, its sources are not.
      if (!same(sources, cited) || settled < read.length || !shown.startsWith(read)) [read, pieces, letters, beyond] = ["", [], 0, false];
      cited = sources;
      if (settled - read.length > least) {
        const document = parse(shown.slice(read.length, settled), false);
        pieces = [...pieces, { document, from: letters }];
        letters += lettersIn(document.blocks);
        read = shown.slice(0, settled);
      }
      beyond ||= shown.length - read.length > LONG;
      if (beyond) return now = undefined;
      const last = parse(shown.slice(read.length), true);
      return now = { pieces: [...pieces, { document: last, from: letters }], letters: letters + lettersIn(last.blocks) };
    },
    /** Once no more will come: one reading of all of it decides, and a piece stays only where it is the same there. */
    finish(markdown: string, sources: readonly Source[] = []): Grown | undefined {
      if (!now) return undefined;
      cited = sources;
      const { blocks, footnotes } = parse(markdown, false);
      const kept: Piece[] = [];
      let place = 0;
      for (const piece of now.pieces) {
        const next = place + piece.document.blocks.length;
        if (next === place || piece.document.footnotes?.length || !same(blocks.slice(place, next), piece.document.blocks)) break;
        kept.push(piece);
        place = next;
      }
      const before = lettersIn(blocks.slice(0, place));
      const rest = blocks.slice(place);
      // If it goes on after this, it does so from what was wrong.
      if (kept.length < pieces.length) beyond = true;
      if (!rest.length && !footnotes?.length && kept.length) return { pieces: kept, letters: before };
      return { pieces: [...kept, { document: { blocks: rest, ...(footnotes && { footnotes }) }, from: before }], letters: before + lettersIn(rest) };
    },
  };
}

type Part = TextViewBlock | TextViewInline;

/** The parts within a part. */
function within(part: Part): readonly (readonly Part[])[] {
  if (part.type === "list") return part.items.map(({ children }) => children);
  if (part.type === "table") return [part.head, ...(part.rows ?? [])].flatMap((row) => row.map(({ content }) => content));
  if (part.type === "details") return [part.summary, part.children];
  return ["content" in part && part.content, "children" in part && part.children].filter((parts) => Array.isArray(parts));
}

const own = (part: Part) => part.type === "text" ? part.text.length : part.type === "code" || part.type === "codeBlock" ? part.code.length : 1;
const sum = (numbers: readonly number[]) => numbers.reduce((all, next) => all + next, 0);
export const lettersIn = (parts: readonly Part[]): number => sum(parts.map((part) => part.type === "codeBlock" ? own(part) : sum(within(part).map(lettersIn)) || own(part)));

/** Letters that came at the same time: from this one on. */
export interface Stretch { from: number; at: number }

/** Keeps when the newest letters came, until they are wholly there. */
export function createStretches() {
  let known = 0;
  let young: Stretch[] = [];
  return {
    /** The newest stretches now that there are so many letters. Without `soft` all show as if they had always been there. */
    of(letters: number, now: number, soft = true): readonly Stretch[] {
      // What was taken for something else, such as the marks of a link, can make the text shorter.
      young = soft ? young.filter(({ from, at }) => from < letters && now - at < FADE) : [];
      if (soft && letters > known) young.push({ from: known, at: now });
      known = letters;
      return young;
    },
  };
}

/** A color as `#rrggbbaa`, by how much of it is there. */
export const thinned = (color: string, share: number) => `${color.slice(0, 7)}${Math.round(share * parseInt(color.slice(7) || "ff", 16)).toString(16).padStart(2, "0")}`;

/** The steps in which a word comes in. */
const STEPS = 8;
/** How much of its color a stretch has: most of it soon. */
function shareOf({ at }: Stretch, now: number): number {
  const left = 1 - Math.min(1, Math.max(0, now - at) / FADE);
  return Math.round((1 - left * left) * STEPS) / STEPS;
}

/** The pieces of a text whose first letter is at `from`, each with how much of its color it has. */
export function piecesOf(text: string, from: number, young: readonly Stretch[], now: number): { text: string; share: number }[] {
  const pieces: { text: string; share: number }[] = [];
  const add = (start: number, end: number, share: number) => {
    const [low, high] = [Math.max(0, start - from), Math.min(text.length, end - from)];
    if (low < high) pieces.push({ text: text.slice(low, high), share });
  };
  add(from, young[0]?.from ?? Infinity, 1);
  for (let index = 0; index < young.length;) {
    const { from: start } = young[index]!;
    const share = shareOf(young[index]!, now);
    // Those that look alike are one piece: each more is work in each frame.
    while (index < young.length && shareOf(young[index]!, now) === share) index++;
    add(start, young[index]?.from ?? Infinity, share);
  }
  return pieces;
}

/** The colors that words have, as `#rrggbbaa`. */
export interface Inks { text: string; link: string; /** The head of a table and a done task. */ muted: string }

/** This piece with the newest letters of the text as far as they are there. What is older stays the same object. */
export function fadedIn({ document, from: start }: Piece, young: readonly Stretch[], now: number, inks: Inks): TextViewDocument {
  if (!young.length) return document;
  const first = young[0]?.from ?? Infinity;
  let place = start;
  const through = <P extends Part>(parts: readonly P[], ink: string): P[] => parts.flatMap((part): P[] => {
    const from = place;
    const letters = lettersIn([part]);
    if (from + letters <= first) {
      place += letters;
      return [part];
    }
    if (part.type === "text") {
      place += letters;
      return piecesOf(part.text, from, young, now).map(({ text, share }): TextViewInline =>
        share < 1 ? { type: "textStyle", color: thinned(ink, share), content: [{ type: "text", text }] } : { type: "text", text }) as P[];
    }
    const inner = <Q extends Part>(content: readonly Q[], its = ink) => through(content, its);
    if (part.type === "list") return [{ ...part, items: part.items.map((item) => ({ ...item, children: inner(item.children, item.checked ? inks.muted : ink) })) }];
    if (part.type === "table") {
      const row = (cells: typeof part.head, its = ink) => cells.map((cell) => ({ ...cell, content: inner(cell.content, its) }));
      return [{ ...part, head: row(part.head, inks.muted), rows: part.rows?.map((cells) => row(cells)) }];
    }
    if (part.type === "details") return [{ ...part, summary: inner(part.summary), children: inner(part.children) }];
    if (part.type !== "codeBlock" && "content" in part && part.content) return [{ ...part, content: inner(part.content, part.type === "link" ? inks.link : ink) }];
    if ("children" in part && part.children) return [{ ...part, children: inner(part.children) }];
    place = from + letters;
    return [part];
  });
  return { ...document, blocks: through(document.blocks, inks.text) };
}
