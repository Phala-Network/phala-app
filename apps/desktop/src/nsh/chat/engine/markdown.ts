import type { Source } from "./types";

/** What opens or closes a block of code, wherever it stands. A line with more backticks after the marks is a sentence that begins with code. */
const FENCE = /^\s*(?:[-*+]\s+|\d+[.)]\s+|>\s*)*(`{3,}(?!`|.*`)|~{3,})/;

/** Changes each line that is not code. */
function outsideCode(markdown: string, change: (line: string) => string): string {
  let fence = "";
  return markdown.split("\n").map((line) => {
    const mark = FENCE.exec(line)?.[1];
    if (fence) {
      if (mark?.startsWith(fence) && line.trim() === mark) fence = "";
      return line;
    }
    if (mark) {
      fence = mark;
      return line;
    }
    return change(line);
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
