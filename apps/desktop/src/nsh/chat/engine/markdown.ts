import type { Source } from "./types";

/** What opens or closes a block of code, wherever it stands. A line with more backticks after the marks is a sentence that begins with code. */
const FENCE = /^\s*(?:[-*+]\s+|\d+[.)]\s+|>\s*)*(`{3,}(?!`|.*`)|~{3,})/;

/** Changes each line that is not code. */
function outsideCode(markdown: string, change: (line: string, last: boolean) => string): string {
  let fence = "";
  return markdown.split("\n").map((line, index, lines) => {
    const mark = FENCE.exec(line)?.[1];
    if (fence) {
      if (mark?.startsWith(fence) && line.trim() === mark) fence = "";
      return line;
    }
    if (mark) {
      fence = mark;
      return line;
    }
    return change(line, index === lines.length - 1);
  }).join("\n");
}

/** Makes a link of each `[n]` that names a source of the reply, and of nothing else. */
export function citeSources(markdown: string, sources: readonly Source[]): string {
  if (!sources.length) return markdown;
  // The view shows the title over the address while the pointer rests on the number. The title is
  // what a page says of itself: with its marks as numbers it cannot end the link, nor a formula or
  // code that the reply began before it, where a backslash would not help.
  const title = (text: string) => text.trim().replace(/\s+/g, " ").replace(/[^\p{L}\p{N} ]/gu, (mark) => `&#${mark.codePointAt(0)};`);
  const links = new Map(sources.filter(({ url }) => /^https?:/i.test(url)).map((source) =>
    [source.n, `<${source.url.replace(/[<>\s]/g, encodeURIComponent)}>${source.title.trim() && ` "${title(source.title)}"`}`]));
  // Code within a line is every second piece.
  return outsideCode(markdown, (line) => line.split(/(`+[^`]*`+)/).map((piece, index) => index % 2 ? piece : piece.replace(/\[(\d{1,3})\](?!\()/g, (mark, n) => {
    const link = links.get(Number(n));
    return link ? `[\\[${n}\\]](${link})` : mark;
  })).join(""));
}

/**
 * Models often write a display formula on one line, `$$x$$`, which the Markdown
 * view sets small like a formula inside a sentence. This puts the marks on lines
 * of their own, the form it shows large. Code stays as it is.
 */
export function displayMath(markdown: string): string {
  if (!markdown.includes("$$")) return markdown;
  return outsideCode(markdown, (line) => {
    const formula = /^( *)\$\$(?!\$)(.+?)\$\$\s*$/.exec(line);
    return formula && !formula[2]!.includes("$$") ? `${formula[1]}$$\n${formula[1]}${formula[2]!.trim()}\n${formula[1]}$$` : line;
  });
}

/**
 * While a reply is written, NSH shows a formula whose end is yet to come, but not one that begins with a number,
 * which could be a price: the reader would see its TeX. This closes it once it is told from a price, as Streamdown
 * does (`inlineKatex`), and holds back what could still be either.
 */
export function openFormula(markdown: string): string {
  return outsideCode(markdown, (line, last) => {
    if (!last) return line;
    // Code within the line and the formulas that are closed, blanked out so that the places stay.
    const open = line.replace(/`+[^`]*`+|(?<![\\$])\$[^\s$](?:[^$]*[^\s$\\])?\$(?!\d)/g, (closed) => " ".repeat(closed.length));
    const from = /(?<![\\$`])\$(?:\d[^$`]*)?$/.exec(open)?.index;
    if (from === undefined) return line;
    const formula = line.slice(from + 1);
    if (/^[\d\s.,+\-*/()<>]*\\?$/.test(formula)) return line.slice(0, from);
    return /[\\^_=]|^[\d.]+(?![kmbt])[a-z](?![a-z])/i.test(formula) ? `${line.replace(/[\s\\]+$/, "")}$` : line;
  });
}

/** The cells of a table's line. A mark with a backslash is text. */
const cellsIn = (line: string) => line.trim().replace(/^\||(?<!\\)\|$/g, "").split(/(?<!\\)\|/);

/**
 * While a reply is written, a table is one only from its second line on: until then the reader would see the first
 * with its marks. This holds both back until the second is whole, as markdown-to-jsx does. After that a cell comes
 * when it is whole, as each word in it could widen its column and move the others.
 */
export function openTable(markdown: string): string {
  const head = /(?:^|\n)( *\|[^\n]*)(?:\n([ |:-]*))?$/.exec(markdown);
  if (!head) return markdown;
  const before = markdown.slice(0, head.index);
  // A line below another one of the table, or within code.
  if (openCode(before)) return markdown;
  if (/(?:^|\n) *\|[^\n]*$/.test(before)) return markdown.slice(0, markdown.length - /(?:\\.|[^|\n])*$/.exec(markdown)![0].length);
  return head[2] !== undefined && cellsIn(head[2]).filter((cell) => cell.includes("-")).length >= cellsIn(head[1]!).length ? markdown : before;
}

/** What begins a block that cannot belong to the one before it: a title, or a word without a mark or a number before it. */
const BEGINS = /^(?:#{1,6} |(?:\*\*|["“‘(（])?\p{L}{2})/u;

/** What is settled of a text that is still written, and where a formula on lines of its own begins that has yet to end. */
function scan(markdown: string): { settled: number; formula?: number } {
  let fence = "";
  let formula: { end: string; from: number } | undefined;
  let empty = false;
  let settled = 0;
  for (let from = 0; from < markdown.length;) {
    const to = markdown.indexOf("\n", from) + 1 || markdown.length;
    const line = markdown.slice(from, to);
    const mark = FENCE.exec(line)?.[1];
    if (empty && !fence && !formula && BEGINS.test(line)) settled = from;
    if (fence) { if (mark?.startsWith(fence) && line.trim() === mark) fence = ""; }
    else if (mark) fence = mark;
    else if (formula) { if (line.includes(formula.end)) formula = undefined; }
    else if ((line.match(/\$\$/g)?.length ?? 0) % 2) formula = { end: "$$", from: from + line.lastIndexOf("$$") };
    else if (line.lastIndexOf("\\[") > line.lastIndexOf("\\]")) formula = { end: "\\]", from: from + line.lastIndexOf("\\[") };
    empty = !line.trim();
    from = to;
  }
  return { settled, formula: formula?.from };
}

/** The end of what nothing that follows can change, for a text that is still written: at an empty line outside of code and formulas, before a line that begins a block. */
export const settledEnd = (markdown: string): number => scan(markdown).settled;

/** While a reply is written, a formula on lines of its own comes when it is whole, as LobeHub does. It stands in the middle, so each new letter would move it. */
export const openDisplay = (markdown: string): string => markdown.slice(0, scan(markdown).formula);

/** The block of code at the end of a text that has yet to close it, and what is before it. None for one within a list or quote. */
export function openCode(markdown: string): { before: string; fence: string; language: string; code: string } | undefined {
  let open: { fence: string; from: number; line: string } | undefined;
  for (let from = 0; from <= markdown.length;) {
    const end = (markdown.indexOf("\n", from) + 1 || markdown.length + 1) - 1;
    const line = markdown.slice(from, end);
    const fence = FENCE.exec(line)?.[1];
    if (!open) open = fence ? { fence, from, line } : undefined;
    else if (fence?.startsWith(open.fence) && line.trim() === fence) open = undefined;
    from = end + 1;
  }
  if (!open || !open.line.startsWith(open.fence)) return undefined;
  const { fence, from, line } = open;
  return { before: markdown.slice(0, from), fence, language: /^\S*/.exec(line.slice(fence.length).trim())![0], code: markdown.slice(from + line.length + 1) };
}
