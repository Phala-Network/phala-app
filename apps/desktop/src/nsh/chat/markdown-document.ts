// How a text in Markdown becomes what is shown, searched, copied and read aloud.
import { type TextViewBlock, type TextViewDocument, type TextViewInline, TextView } from "nsh/base";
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

/**
 * For each formula in `$$…$$` that is alone on a line, whether it is so each time the text has it. Models often write
 * a display formula like this, which NSH sets small, as one inside a sentence, and does not tell from it.
 */
function aloneOnLine(text: string): Map<string, boolean[]> {
  const times = new Map<string, boolean[]>();
  if (!text.includes("$$")) return times;
  const lines = text.split("\n").map((line) => ({ parts: line.split(/\$+|\\[()]/).slice(1, -1).map((part) => part.trim()), alone: /^\$\$[^$]+\$\$$/.test(line.trim()) }));
  for (const { parts, alone } of lines) if (alone) times.set(parts.join(""), []);
  for (const { parts, alone } of lines) for (const part of parts) times.get(part)?.push(alone);
  return times;
}

/** A passage without the room at its ends, where there were line breaks. */
const trimmed = (content: TextViewInline[]): TextViewInline[] => content.flatMap((part, index): TextViewInline[] => {
  if (part.type !== "text") return [part];
  const end = index === content.length - 1 ? part.text.trimEnd() : part.text;
  const text = index ? end : end.trimStart();
  return text ? [{ ...part, text }] : [];
});

/**
 * The Markdown as NSH reads it, with a link for each `[n]` that names a source, and with formulas that are alone on
 * their line on their own. Both are put into what was read and never into the text, so code stays as it was written.
 */
export function readReply(text: string, sources: readonly Source[] = [], options?: { streaming: boolean; groupUrls?: boolean }): TextViewDocument {
  const links = new Map(sources.filter(({ url }) => /^https?:/i.test(url)).map((source) => [source.n, source]));
  const alone = aloneOnLine(text);
  // At the end of a text that is still written NSH leaves out the marks of what could become a link.
  const document = TextView.parse(options?.streaming && text.endsWith("]") ? `${text}\n` : text, options);
  const groupUrls = options?.groupUrls && /https?:\/\//i.test(text);
  if (!links.size && !alone.size && !groupUrls) return document;
  const large = new Set<TextViewInline>();
  const citedText = (words: string): TextViewInline[] => {
    const parts: TextViewInline[] = [];
    let from = 0;
    for (const { 0: mark, 1: n, index } of words.matchAll(/\[(\d{1,3})\]/g)) {
      const source = links.get(Number(n));
      if (!source) continue;
      if (index > from) parts.push({ type: "text", text: words.slice(from, index) });
      // The view shows the title over the address while the pointer rests on the number.
      const title = source.title.trim().replace(/\s+/g, " ");
      parts.push({ type: "link", url: source.url, ...(title && { title }), content: [{ type: "text", text: mark }] });
      from = index + mark.length;
    }
    if (from < words.length) parts.push({ type: "text", text: words.slice(from) });
    return parts;
  };
  const cited = (content: TextViewInline[]): TextViewInline[] => content.flatMap((part): TextViewInline[] => {
    if (part.type === "text") return citedText(part.text);
    // A bare URL is one inline box. A named link and a citation still flow with the sentence.
    if (groupUrls && part.type === "link" && /^https?:/i.test(part.url) && part.content.length === 1) {
      const [label] = part.content;
      if (label?.type === "text" && label.text === part.url) return [{ type: "custom", name: "url", text: part.url, content: part.content }];
    }
    if (part.type === "math" && alone.get(part.tex.trim())?.shift()) large.add(part);
    return [part.type !== "link" && "content" in part && part.content ? { ...part, content: cited(part.content) } : part];
  });
  const arranged = (blocks: TextViewBlock[]): TextViewBlock[] => blocks.flatMap((block): TextViewBlock[] => {
    switch (block.type) {
      case "paragraph": {
        const content = cited(block.content);
        const parts: TextViewBlock[] = [];
        let from = 0;
        const passage = (to: number) => {
          const inline = trimmed(content.slice(from, to));
          if (inline.length) parts.push({ ...block, content: inline });
        };
        content.forEach((part, index) => {
          if (part.type !== "math" || !large.has(part)) return;
          passage(index);
          parts.push({ type: "math", tex: part.tex.trim() });
          from = index + 1;
        });
        if (!from) return [{ ...block, content }];
        passage(content.length);
        return parts;
      }
      case "heading": return [{ ...block, content: cited(block.content) }];
      case "blockquote": return [{ ...block, children: arranged(block.children) }];
      case "list": return [{ ...block, items: block.items.map((item) => ({ ...item, children: arranged(item.children) })) }];
      case "table": {
        const row = (cells: typeof block.head) => cells.map((cell) => ({ ...cell, content: cited(cell.content) }));
        return [{ ...block, head: row(block.head), ...(block.rows && { rows: block.rows.map(row) }) }];
      }
      case "details": return [{ ...block, summary: cited(block.summary), children: arranged(block.children) }];
      default: return [block];
    }
  });
  return { ...document, blocks: arranged(document.blocks), ...(document.footnotes && { footnotes: document.footnotes.map((note) => ({ ...note, children: arranged(note.children) })) }) };
}

/** What a reply shows. */
export const readMarkdown = (text: string, sources?: readonly Source[]): TextViewDocument =>
  isHeavy(text) ? asDocument(text) : readReply(text, sources);
