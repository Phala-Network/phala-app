import { TextView } from "nsh/base";
import { expect, test } from "nsh/test";
import { asDocument, heavyWhileWritten, isHeavy, readMarkdown } from "./markdown-document";

const table = (columns: number, rows: number) => ["name", "---", ...Array<string>(rows).fill("12.50")].map((cell) => `|${`${cell}|`.repeat(columns)}`).join("\n");
const SECTION = `## A heading

Some **bold** words, \`code\`, a [link](https://example.com), snake_case and *more* of $x$. ${"The quick brown fox jumps over the lazy dog. ".repeat(13)}

- one
  - two<br>three

| Name | Price |
| --- | --- |
| Apple | 1 |

\`\`\`ts
const list: Array<string> = ["a", \`b\`];
\`\`\`

`;

const LONG: Record<string, string> = {
  "a long reply": SECTION.repeat(125),
  "a wide table": table(10, 200),
  "a long table": table(4, 500),
  "a reply with folded parts": "<details><summary>a</summary>\n\nb\n\n</details>\n\n".repeat(300),
  "one long line": "word ".repeat(60000),
  "long code": `\`\`\`\n${"a = b\n".repeat(6000)}\`\`\``,
};
for (const [name, text] of Object.entries(LONG)) {
  test(`${name} keeps its form`, () => {
    expect(readMarkdown(text)).toEqual(TextView.parse(text));
  });
}

const HEAVY: Record<string, string> = {
  "a table": table(10, 400),
  "a wide table": table(400, 10),
  "short rows": `${table(100, 0)}\n${"\u00a0\n|a|\n".repeat(100)}`,
  "lines of another system": table(10, 500).replaceAll("\n", "\r"),
  "a table of HTML": `<table><tr>${"<td>a</td>".repeat(100)}</tr>${"<tbody><td>a</td></tbody>".repeat(100)}</table>`,
  "cells over several columns": `<table><tr>${'<td colspan="50">a</td>'.repeat(10)}</tr>${"<tr><td>a</td></tr>".repeat(20)}</table>`,
  "bold words": "a **b** ".repeat(1500),
  "links": "[a](b)\n\n".repeat(2500),
  "one link": `[a]: b "${"c".repeat(20000)}"\n\n${"[a] ".repeat(500)}`,
  "numbers of sources": "[1]\n\n".repeat(3000),
  "addresses": "www.example.com ".repeat(3000),
  "pictures": '<img src="a.png">\n\n'.repeat(1000),
  "formulas": "$a$\n\n".repeat(1500),
  "code": "    a\n\nb\n\n".repeat(700),
  "items": "- a\n".repeat(5000),
  "headings": "# a\n".repeat(4000),
  "lines": "a\n".repeat(20000),
  "tags": "<b>a ".repeat(500),
  "lists of HTML": "<OL>a ".repeat(120),
  "comments": "a <!-- ".repeat(500),
  "items in items": `${"- ".repeat(200)}a`,
  "quotes": `${"> ".repeat(200)}a`,
};
for (const [name, text] of Object.entries(HEAVY)) {
  test(`${name}, too many to draw soon, are shown as they were written`, () => {
    expect(readMarkdown(text)).toEqual(asDocument(text));
    expect(TextView.plainText(asDocument(text))).toBe(text);
  });
}

for (const [name, from, piece] of [["short rows", table(400, 0), "\na"], ["cells over several columns", "<table><tr>", '<td colspan="64">'], ["items", "- a\n".repeat(2986), "- a\n".repeat(8)]] as const) {
  test(`${name} are text as soon as they are heavy, also while a reply is written`, () => {
    const isHeavyNow = heavyWhileWritten();
    let text = from;
    while (!isHeavyNow(text)) {
      expect(isHeavy(text)).toBe(false);
      text += piece;
    }
    expect(isHeavy(text)).toBe(true);
  });
}

test("while a reply is written, names in brackets count as the links they may become", () => {
  const names = `${"[a] ".repeat(900)}\n\n`.repeat(5);
  expect(isHeavy(names)).toBe(false);
  expect(heavyWhileWritten()(names)).toBe(true);
  expect(heavyWhileWritten()(`\`\`\`\n${names}\`\`\``)).toBe(false);
});

for (const piece of ["`", "_", "*", "- ", "1", " ", "|", "|-", "|-\n", "<", "<a", "</a", "<!--", "<td", "$$", "$$ ", "[", "[1", "](", "]:", ">", "\n", "\r", "```", "\n```", "~~~ "]) {
  test(`to decide takes no longer than the length, ${JSON.stringify(piece)}`, () => {
    const start = Date.now();
    isHeavy(`${piece.repeat(50_000 / piece.length)}a\`\n${"a\n".repeat(5000)}`);
    expect(Date.now() - start).toBeLessThan(1000);
  });
}
