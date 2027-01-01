// A text in Markdown that is still written: where it can be taken apart for good, and what of its end waits.
//
// Each line is looked at once, when it is whole, and after that only the last one. What a line is follows from
// the lines before it by CommonMark's rules for blocks, as far as they are certain.

/** What the lines up to some place leave open. */
interface Lines {
  /** A block of code at the outer level, from its first line on. */
  fence?: { mark: string; from: number; body: number; language: string };
  /** One within a list or a quote, which ends with that at the latest. */
  inner?: { mark: string; quotes: number };
  /** Where the text of the outer list's entry begins, in letters from the left. 0 outside of lists. */
  item: number;
  /** A formula on lines of its own. */
  display?: { end: "$$" | "\\]"; from: number };
  /** The rows in a run of them, and whether they are a table. */
  rows: number;
  head: { from: number; cells: number };
  table: boolean;
  /** The line before is empty. */
  empty: boolean;
  /** From here on nothing is certain: it is not taken apart any more. */
  lost: boolean;
  /** The last place where it can be. */
  settled: number;
}

const START: Lines = { item: 0, rows: 0, head: { from: 0, cells: 0 }, table: false, empty: false, lost: false, settled: 0 };

/** What begins a block at the outer level after an empty line, whatever stood before it: a title, or a word without a mark, a number or a space before it. */
const BEGINS = /^(?:#{1,6} |(?:\*\*|["“‘(（])?\p{L}{2})/u;
const ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])( +|$)/;
/** The second line of a table. */
const RULE = /^[ |:-]*$/;
/** A last line, or a formula, that is longer than this does not wait. */
const MOST_HELD = 2000;

/** The spaces before its text. A tab is at least as much as the four that make code. */
function indentOf(line: string): number {
  const room = line.slice(0, line.length - line.trimStart().length);
  return room.length + (room.includes("\t") ? 3 : 0);
}

/** The marks with which a block of code begins here, and what follows them. */
function opens(line: string): { mark: string; info: string } | undefined {
  const mark = /^(?:`{3,}|~{3,})/.exec(line)?.[0];
  if (!mark) return undefined;
  const info = line.slice(mark.length);
  // A line with more backticks after the marks is a sentence that begins with code.
  return mark[0] === "`" && info.includes("`") ? undefined : { mark, info };
}

/** Whether this line ends the block of code that began with `mark`. */
function closes(line: string, mark: string): boolean {
  const marks = line.trim();
  return marks.length >= mark.length && marks === mark[0]!.repeat(marks.length) && indentOf(line) <= 3;
}

/** The marks of quotes and lists before the text of a line, as far as anyone nests them. */
const marksOf = (line: string) => /^[ >\t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t][ >\t]*){0,16}/.exec(line)![0];
/** The line without them. */
const bare = (line: string) => line.slice(marksOf(line).length);

/** The line without the marks of so many quotes, and nothing else: all after them is code. */
function inQuotes(line: string, quotes: number): string {
  let text = line;
  for (let time = 0; time < quotes && text.trimStart().startsWith(">"); time++) text = text.trimStart().slice(1);
  return text.trimStart();
}

/** The places of the marks that part the cells of a row. One with a backslash is text. */
function partings(row: string): number[] {
  const places: number[] = [];
  for (let at = 0; at < row.length; at++) {
    if (row[at] === "\\") at++;
    else if (row[at] === "|") places.push(at);
  }
  return places;
}

function cellsIn(row: string): string[] {
  const text = row.trim();
  const places = partings(text);
  const cells = [...places, text.length].map((end, index) => text.slice(index ? places[index - 1]! + 1 : 0, end));
  // The marks at both ends stand for no cell.
  return cells.slice(places[0] === 0 ? 1 : 0, places.length && places.at(-1) === text.length - 1 ? -1 : undefined);
}

/** What is open after this line, which begins at `from`. */
function after(before: Lines, line: string, from: number): Lines {
  const now = { ...before, empty: false };
  if (before.fence) {
    if (closes(line, before.fence.mark)) now.fence = undefined;
    return now;
  }
  if (!line.trim()) {
    now.empty = true;
    // No formula has an empty line.
    if (now.display) { now.display = undefined; now.lost = true; }
    now.rows = 0;
    now.table = false;
    return now;
  }
  const indent = indentOf(line);
  const quoted = indent <= 3 && line[indent] === ">";
  // Every list and quote ends before it. Code that was still open in them makes of the empty line what it may.
  if (before.empty && BEGINS.test(line)) {
    if (!now.lost && !now.display && !now.inner) now.settled = from;
    now.item = 0;
    now.inner = undefined;
  }
  if (now.inner?.quotes && !line.trimStart().startsWith(">")) now.inner = undefined;
  const inList = now.item > 0 && indent >= now.item;
  const opening = !inList && indent <= 3 ? opens(line.slice(indent)) : undefined;
  // What looked like the start of a formula was none: code comes first.
  if (now.display && opens(bare(line))) { now.display = undefined; now.lost = true; }
  if (now.display) {
    const text = line.trim();
    if (text.includes(now.display.end)) {
      if (text !== now.display.end && !(now.display.end === "\\]" && text.endsWith("\\]"))) now.lost = true;
      now.display = undefined;
    }
    return now;
  }
  if (opening) {
    now.item = 0;
    now.inner = undefined;
    now.fence = { mark: opening.mark, from, body: from + line.length + 1, language: /^\S*/.exec(opening.info.trim())![0] };
    now.rows = 0;
    now.table = false;
    return now;
  }
  const item = inList || quoted ? undefined : ITEM.exec(line);
  if (item) {
    now.inner = undefined;
    now.item = item[1]!.length + item[2]!.length + (item[3]!.length >= 1 && item[3]!.length <= 4 ? item[3]!.length : 1);
  }
  if (now.inner) {
    if (closes(inQuotes(line, now.inner.quotes), now.inner.mark)) now.inner = undefined;
    return now;
  }
  const text = bare(line);
  const within = opens(text);
  if (within && (inList || item || quoted)) {
    now.inner = { mark: within.mark, quotes: marksOf(line).split(">").length - 1 };
    return now;
  }
  // The name of a link or a footnote changes what stands anywhere, and a tag what follows it.
  if (line.includes("]:") || (indent <= 3 && /^<[a-z!?/]/i.test(line.slice(indent, indent + 2)))) now.lost = true;
  for (const [begin, end] of [["$$", "$$"], ["\\[", "\\]"]] as const) {
    if (text.startsWith(begin) && !text.includes(end, 2)) now.display = { end, from };
  }
  if (line[indent] === "|") {
    now.rows++;
    if (now.rows === 1) now.head = { from, cells: cellsIn(line).length };
    if (now.rows === 2) now.table = RULE.test(line) && cellsIn(line).filter((cell) => cell.includes("-")).length >= now.head.cells;
  } else {
    now.rows = 0;
    now.table = false;
  }
  return now;
}

/** Whether a line is code, or a mark around it. */
const isCode = (before: Lines, now: Lines) => Boolean(before.fence || now.fence || before.inner || now.inner);

/**
 * NSH shows a formula whose end is yet to come, but not one that begins with a number, which could be a price: the
 * reader would see its TeX. This closes it once it is told from a price, as Streamdown does (`inlineKatex`), and
 * holds back what could still be either.
 */
function openFormula(line: string): string {
  if (!line.includes("$")) return line;
  // Code within the line and the formulas that are closed, blanked out so that the places stay.
  const open = line.replace(/`+[^`]*`+|(?<![\\$])\$[^\s$](?:[^$]*[^\s$\\])?\$(?!\d)/g, (closed) => " ".repeat(closed.length));
  const from = /(?<![\\$`])\$(?:\d[^$`]*)?$/.exec(open)?.index;
  if (from === undefined) return line;
  const formula = line.slice(from + 1);
  if (/^[\d\s.,+\-*/()<>]*\\?$/.test(formula)) return line.slice(0, from);
  if (!/[\\^_=]|^[\d.]+(?![kmbt])[a-z](?![a-z])/i.test(formula)) return line;
  let end = line.length;
  while (line[end - 1] === "\\" || !line[end - 1]!.trim()) end--;
  return `${line.slice(0, end)}$`;
}

export interface LiveText {
  /** The text as it shows now: without what at its end is still to be told from something else, or would move what stands there. */
  shown: string;
  /** Nothing that follows can change what stands before this place. */
  settled: number;
  /** The code at its end that has yet to close: where it begins, its language, and what there is of it. None for code within a list or a quote. */
  code?: { from: number; language: string; code: string };
}

/** What waits at the end of the text, whose last line begins at `from`. */
function shownOf(markdown: string, before: Lines, now: Lines, last: string, from: number): string {
  const display = now.display?.from;
  if (display !== undefined && markdown.length - display <= MOST_HELD) return markdown.slice(0, display);
  if (isCode(before, now) || now.display || last.length > MOST_HELD) return markdown;
  const cut = (at: number) => markdown.slice(0, Math.max(0, at - 1));
  const row = last[indentOf(last)] === "|";
  // A table is one only from its second line on: until then the reader would see the first with its marks. Both wait
  // until the second is whole, as in markdown-to-jsx.
  if (row && before.rows === 0) return cut(from);
  if (before.rows === 1 && RULE.test(last)) return now.table ? markdown : cut(before.head.from);
  // After that a cell comes when it is whole, as each word in it could widen its column and move the others.
  if (row && before.table) return markdown.slice(0, from + (partings(last).at(-1) ?? -1) + 1);
  return markdown.slice(0, from) + openFormula(last);
}

/** Reads a text that grows. `looked` counts the letters it has looked at. */
export function createLiveText() {
  let known = "";
  /** Where the first line begins that is not whole, and what the ones before it leave open. */
  let from = 0;
  let lines = START;
  let looked = 0;
  return {
    looked: () => looked,
    read(markdown: string): LiveText {
      if (!markdown.startsWith(known)) [known, from, lines] = ["", 0, START];
      let searched = Math.max(from, known.length);
      looked += markdown.length - searched;
      known = markdown;
      for (let end; (end = markdown.indexOf("\n", searched)) >= 0;) {
        lines = after(lines, markdown.slice(from, end), from);
        looked += end - from;
        from = searched = end + 1;
      }
      const last = markdown.slice(from);
      // What a line is shows at its start. One that does not end is not gone over again with each letter.
      const now = after(lines, last.slice(0, MOST_HELD), from);
      looked += Math.min(last.length, MOST_HELD);
      const { fence } = now;
      if (!fence) return { shown: shownOf(markdown, lines, now, last, from), settled: now.settled };
      // The start of its last line may be that of its end.
      const ends = lines.fence && from > fence.body && last.trim() && closes(last.trim().padEnd(fence.mark.length, last.trim()[0]), fence.mark) && indentOf(last) <= 3;
      return { shown: markdown, settled: now.settled, code: { from: fence.from, language: fence.language, code: lines.fence ? markdown.slice(fence.body, ends ? from - 1 : undefined) : "" } };
    },
  };
}

export const liveText = (markdown: string): LiveText => createLiveText().read(markdown);
