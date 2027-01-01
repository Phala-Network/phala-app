// A reply's Markdown while it is written: read anew only where it can still change, its newest words coming in softly.
import { type TextViewBlock, type TextViewDocument, type TextViewInline, TextView } from "nsh/base";
import { openDisplay, openFormula, openTable, settledEnd } from "./engine/markdown";
import type { Source } from "./engine/types";
import { viewMarkdown } from "./markdown-document";

/** How long a new word takes to come in. */
export const FADE = 180;
/** What gives a name to a link or a footnote, and tags that hold blocks: these change what stands before or after them. */
const FAR_REACHING = /^ {0,3}(?:\[[^\]\n]+\]:|<[a-z!?/])/im;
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

/**
 * Reads a growing text in pieces. What is finished is read once and keeps a view of its
 * own, as the memoized blocks of Streamdown (Apache-2.0) do, so that it stays as it is on
 * the page and costs nothing more. Undefined for a long text that cannot be taken apart.
 */
export function growingDocument(least = PIECE): (markdown: string, live: boolean, sources?: readonly Source[]) => Grown | undefined {
  let read = "";
  let pieces: readonly Piece[] = [];
  let letters = 0;
  let cited: readonly Source[] = [];
  let whole = false;
  return (markdown, live, sources = []) => {
    // The list is another one each time the reply changes, its sources are not.
    const same = sources.length === cited.length && sources.every((source, index) => source === cited[index]);
    if (!same || !markdown.startsWith(read)) [read, pieces, letters, whole] = ["", [], 0, false];
    cited = sources;
    if (!whole && FAR_REACHING.test(markdown.slice(read.length))) [read, pieces, letters, whole] = ["", [], 0, true];
    if (whole && markdown.length > LONG) return undefined;
    const end = whole || markdown.length - read.length < least ? 0 : settledEnd(markdown.slice(read.length));
    if (end > least) {
      const document = TextView.parse(viewMarkdown(markdown.slice(read.length, read.length + end), sources));
      pieces = [...pieces, { document, from: letters }];
      letters += lettersIn(document.blocks);
      read = markdown.slice(0, read.length + end);
    }
    const rest = markdown.slice(read.length);
    const last = TextView.parse(viewMarkdown(live ? openTable(openFormula(openDisplay(rest))) : rest, sources), { streaming: live });
    return { pieces: [...pieces, { document: last, from: letters }], letters: letters + lettersIn(last.blocks) };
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
const lettersIn = (parts: readonly Part[]): number => sum(parts.map((part) => part.type === "codeBlock" ? own(part) : sum(within(part).map(lettersIn)) || own(part)));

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
