/**
 * Models often write a display formula on one line, `$$x$$`, which the Markdown
 * view sets small like a formula inside a sentence. This puts the marks on lines
 * of their own, the form it shows large. Code stays as it is.
 */
export function displayMath(markdown: string): string {
  if (!markdown.includes("$$")) return markdown;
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
    const formula = /^( *)\$\$(?!\$)(.+?)\$\$\s*$/.exec(line);
    return formula && !formula[2]!.includes("$$") ? `${formula[1]}$$\n${formula[1]}${formula[2]!.trim()}\n${formula[1]}$$` : line;
  }).join("\n");
}
