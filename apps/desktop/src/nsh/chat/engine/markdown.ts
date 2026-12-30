import type { Source } from "./types";

/** Changes each line that is not code. */
function outsideCode(markdown: string, change: (line: string) => string): string {
  let fence = "";
  return markdown.split("\n").map((line) => {
    const mark = /^\s*(?:[-*+]\s+|\d+[.)]\s+|>\s*)*(`{3,}|~{3,})/.exec(line)?.[1];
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
  const addresses = new Map(sources.filter(({ url }) => /^https?:/i.test(url)).map(({ n, url }) => [n, url.replace(/[<>\s]/g, encodeURIComponent)]));
  // Code within a line is every second piece.
  return outsideCode(markdown, (line) => line.split(/(`+[^`]*`+)/).map((piece, index) => index % 2 ? piece : piece.replace(/\[(\d{1,3})\](?!\()/g, (mark, n) => {
    const address = addresses.get(Number(n));
    return address ? `[\\[${n}\\]](<${address}>)` : mark;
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
