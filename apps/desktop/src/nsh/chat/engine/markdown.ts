import { outsideCode } from "./live-text";
import type { Source } from "./types";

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
    const text = line.trim();
    const formula = text.slice(2, -2);
    if (text.length < 5 || !text.startsWith("$$") || !text.endsWith("$$") || formula.startsWith("$") || formula.includes("$$")) return line;
    const room = line.slice(0, line.indexOf("$"));
    return room.trim() ? line : `${room}$$\n${room}${formula.trim()}\n${room}$$`;
  });
}
