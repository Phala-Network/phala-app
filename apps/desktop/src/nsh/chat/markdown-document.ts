// How a text in Markdown becomes what is shown, searched, copied and read aloud.
import { type TextViewDocument, TextView } from "nsh/base";
import { citeSources, displayMath } from "./engine/markdown";
import type { Source } from "./engine/types";

/** The size of what is drawn: a mark counts 1, a cell of a table 3, a line a half, and what follows more. This much takes about a second on a desktop. */
const MOST_TO_DRAW = 10_000;
/** At the ends of a formula and of code and before a picture, each a view of its own. */
const OWN_VIEW = /\$+|\\[()[\]]|```|~~~|!\[/g;
const OF_OWN_VIEW = 6;
/** Marks between two empty lines, and tags that have no end. */
const MOST_MARKS_TOGETHER = 2000;
const MOST_OPEN_TAGS = 400;
/** A list within a list takes more than other tags do. */
const LIST_TAG = 4;
/** Lists and quotes that begin in one line. */
const MANY_WITHIN = /^(?:[ \t]*(?:>|(?:[-*+]|\d+[.)])(?=[ \t]))){100}/m;

const most = (numbers: readonly number[]) => numbers.reduce((so, next) => Math.max(so, next), 0);
const count = (text: string, what: RegExp) => text.match(what)?.length ?? 0;

/**
 * Whether this Markdown is better shown as it was written, because NSH 0.10 would
 * take long to draw it. Real documents of up to 100 KB are below all limits. This
 * runs while a reply is written, so its time grows with the text and no faster.
 */
export function isHeavy(markdown: string): boolean {
  let draw = markdown.split("\n").length / 2 + OF_OWN_VIEW * count(markdown, OWN_VIEW);
  for (const passage of markdown.split(/\n\s*\n/)) {
    const marks = count(passage, /([*_~`$[\]@<:])\1*/g);
    if (marks > MOST_MARKS_TOGETHER) return true;
    // A short row of a table is filled up to all columns.
    const columns = passage.includes("|") ? most((passage.match(/^[ \t>|:-]+$/gm) ?? []).map((line) => line.includes("-") ? count(line, /\|/g) : 0)) : 0;
    draw += marks + (columns && 3 * columns * passage.split("\n").length);
  }
  const rows = markdown.split(/<tr/i).slice(1).map((row) => count(row, /<t[dh]/gi));
  draw += 3 * rows.length * most(rows);
  return draw > MOST_TO_DRAW || MANY_WITHIN.test(markdown) || hasManyOpenTags(markdown);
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
