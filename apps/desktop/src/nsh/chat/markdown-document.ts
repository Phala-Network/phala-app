// How a text in Markdown becomes what is shown, searched, copied and read aloud.
import { type TextViewBlock, type TextViewDocument, type TextViewInline, TextView } from "nsh/base";
import { citeSources, displayMath } from "./engine/markdown";
import type { Source } from "./engine/types";

/** What a part takes to draw, against a word in bold. Most of these have a view of their own. */
const WEIGHTS: Readonly<Record<string, number>> = { codeBlock: 14, table: 14, image: 14, math: 8, link: 3, paragraph: 2, heading: 3, blockquote: 2, details: 6 };
const CELL = 2;
/** The most of the others that a letter can add. */
const LETTER = 5;
/** What a name in brackets, or an image by such a name, takes on top once a later line says where it leads. */
const NAMED = 5;
const NAMED_IMAGE = 16;
/** This much takes about a second on a desktop. */
const MOST_TO_DRAW = 12_000;
const MOST_LISTS_WITHIN = 100;

/** NSH reads a text in one go, which cannot be stopped. So these say before what would take it long. */
const MOST_CELLS_TO_READ = 250_000;
/** By tags these are counted far too high: a real table of two columns and 360 rows counts as half of this. */
const MOST_CELLS_BY_TAGS = 1_000_000;
const MOST_LETTERS_TO_READ = 50_000_000;
const MOST_LINES = 12_000;
/** Marks between two empty lines, and tags that have no end. */
const MOST_MARKS_TOGETHER = 2000;
const MOST_OPEN_TAGS = 400;
/** A list within a list takes more than other tags do. */
const LIST_TAG = 4;
/** Lists and quotes that begin in one line. */
const MANY_WITHIN = /^(?:[ \t]*(?:>|(?:[-*+]|\d+[.)])(?=[ \t]))){100}/m;
/** The most columns that one cell of HTML can take. */
const MOST_COLUMNS = 64;

const count = (text: string, what: RegExp) => text.match(what)?.length ?? 0;
const most = (numbers: readonly number[]) => numbers.reduce((so, next) => Math.max(so, next), 0);

/**
 * Whether this Markdown is better shown as it was written, because NSH 0.12 would
 * take long to read or draw it. Real documents of up to 100 KB are below all limits.
 * It judges by what the text becomes: how a text is written says too little.
 */
export const isHeavy = (markdown: string) => load(markdown).left <= 0;

/** `isHeavy` for a reply that is being written, with what its next line could make of the text before. It asks again only when so much has come that the answer could be another. */
export function heavyWhileWritten(): (markdown: string) => boolean {
  let asked = "";
  let room = 0;
  let heavy = false;
  return (markdown) => {
    // Another text is asked about anew, whatever its length.
    if (!markdown.startsWith(asked) || (!heavy && markdown.length >= asked.length + room)) {
      room = roomAfter(markdown);
      asked = markdown;
      heavy = room <= 0;
    }
    return heavy;
  };
}

/** How many letters can follow before the text could be heavy. */
function roomAfter(markdown: string): number {
  const { left, named, columns } = load(markdown);
  // The shortest row has two letters. Tags can make a wide table of a few letters more.
  return Math.min((left - named) / (CELL * columns / 2 + LETTER), /<t/i.test(markdown) ? 64 : 256);
}

interface Load {
  /** What may still be added. */
  left: number;
  /** What the names in brackets could still take. */
  named: number;
  /** Of the widest table. */
  columns: number;
}

function load(markdown: string): Load {
  if (isLongToRead(markdown)) return { left: 0, named: 0, columns: 0 };
  const { blocks, footnotes = [] } = TextView.parse(markdown);
  // The number of a source may become a link.
  const so = { left: MOST_TO_DRAW - 3 * count(markdown, /\[\d{1,3}\]/g), named: 0, columns: 0 };
  weigh(blocks, so);
  for (const { children } of footnotes) weigh(children, so);
  return so;
}

/** Takes the weight of these parts from what is left. Below zero it stops. */
function weigh(parts: readonly (TextViewBlock | TextViewInline)[], so: Load, lists = 0) {
  if (lists > MOST_LISTS_WITHIN) so.left = -1;
  for (const part of parts) {
    if (so.left < 0) return;
    so.left -= WEIGHTS[part.type] ?? 1;
    if (part.type === "text") {
      so.left -= part.text.length / 100;
      so.named += NAMED * count(part.text, /\[/g) + (NAMED_IMAGE - NAMED) * count(part.text, /!\[/g);
    }
    if (part.type === "link") so.left -= (part.url.length + (part.title?.length ?? 0)) / 100;
    if (part.type === "codeBlock") so.left -= part.code.split("\n").length / 2;
    if ("content" in part && part.content) weigh(part.content, so, lists);
    if ("summary" in part) weigh(part.summary, so, lists);
    if ("children" in part && part.children) weigh(part.children, so, lists);
    if (part.type === "list") {
      for (const { children } of part.items) {
        so.left -= 1;
        weigh(children, so, lists + 1);
      }
    }
    if (part.type === "table") {
      // A short row does not name all its cells, but while a reply is written each is drawn.
      const columns = part.align?.length ?? 0;
      so.columns = Math.max(so.columns, columns);
      for (const row of [part.head, ...(part.rows ?? [])]) {
        so.left -= CELL * columns;
        if (so.left < 0) return;
        for (const { content } of row) weigh(content, so, lists);
      }
    }
  }
}

/** These are the most cells and letters that there can be: a table fills its short rows up to the widest, and a link takes its address and title from where they are defined. */
function isLongToRead(written: string): boolean {
  const markdown = written.replace(/\r\n?/g, "\n");
  const lines = markdown.split("\n").length;
  const passages = markdown.split(/\n[ \t]*\n/);
  const columns = most((markdown.match(/^[ \t>|:-]+$/gm) ?? []).map((line) => line.includes("-") ? count(line, /\|/g) + 1 : 0));
  const cells = count(markdown, /<t[dh]/gi) + MOST_COLUMNS * count(markdown, /colspan/gi);
  const definition = most(passages.map((passage) => passage.includes("]:") ? passage.length : 0));
  return lines > MOST_LINES
    || columns * lines > MOST_CELLS_TO_READ
    || cells * count(markdown, /<\/?t(?:r|body|head|foot)/gi) > MOST_CELLS_BY_TAGS
    || definition * count(markdown, /\[/g) > MOST_LETTERS_TO_READ
    || passages.some((passage) => count(passage, /([*_~`$<:])\1*|[[\]@]/g) > MOST_MARKS_TOGETHER)
    || MANY_WITHIN.test(markdown) || hasManyOpenTags(markdown);
}

/** Comments and declarations count as well. */
function hasManyOpenTags(markdown: string): boolean {
  const open = new Map<string, number>();
  let all = 0;
  for (const [mark, end, tag = "!"] of markdown.matchAll(/<(\/?)(?:([a-z][\w-]*)|[!?])|-->/gi)) {
    const name = tag.toLowerCase();
    if (/^(?:br|hr|img)$/.test(name)) continue;
    const its = open.get(name) ?? 0;
    const step = end || mark === "-->" ? -1 : 1;
    if (its + step < 0) continue;
    open.set(name, its + step);
    all += step * (/^[ou]l$/.test(name) ? LIST_TAG : 1);
    if (all > MOST_OPEN_TAGS) return true;
  }
  return false;
}

/** Words as they were typed, shown by the same view as a reply so that matches can be marked. */
export const asDocument = (text: string): TextViewDocument => ({ blocks: [{
  type: "paragraph", content: text.split("\n").flatMap((line, index) => [...(index ? [{ type: "break" as const }] : []), { type: "text" as const, text: line }]),
}] });

/** The Markdown as NSH reads it, with a link for each `[n]` that names a source. */
export const viewMarkdown = (text: string, sources: readonly Source[] = []) => citeSources(displayMath(text), sources);

/** What a reply shows. */
export const readMarkdown = (text: string, sources?: readonly Source[]): TextViewDocument =>
  isHeavy(text) ? asDocument(text) : TextView.parse(viewMarkdown(text, sources));
