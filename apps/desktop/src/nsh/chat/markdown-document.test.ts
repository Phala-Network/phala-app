import { TextView } from "nsh/base";
import { expect, test } from "nsh/test";
import { asDocument, readMarkdown } from "./markdown-document";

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

test("long replies and big tables keep their form", () => {
  for (const text of [SECTION.repeat(125), table(10, 200), table(4, 500), "<details><summary>a</summary>\n\nb\n\n</details>\n\n".repeat(300), "word ".repeat(60000), `\`\`\`\n${"a = b\n".repeat(6000)}\`\`\``]) {
    expect(readMarkdown(text)).toEqual(TextView.parse(text));
  }
});

test("what would take long to draw is shown as it was written, whole", () => {
  for (const text of [
    table(10, 400), table(400, 10), `${table(300, 0)}\n${"|a|\n".repeat(20)}`, `<table><tr>${"<td>a</td>".repeat(100)}</tr>${"<tr><td>a</td></tr>".repeat(100)}</table>`,
    "a **b** ".repeat(1500), "[a](b)\n\n".repeat(4000), "a\n".repeat(20000), "<b>a ".repeat(500), "<OL>a ".repeat(120), "a <!-- ".repeat(500), `${"- ".repeat(200)}a`, `${"> ".repeat(200)}a`,
  ]) {
    expect(readMarkdown(text)).toEqual(asDocument(text));
    expect(TextView.plainText(readMarkdown(text))).toBe(text);
  }
});

test("the time to decide grows no faster than the text", () => {
  for (const piece of ["`", "_", "*", "- ", "1", " ", "|", "|-", "|-\n", "<", "<a", "</a", "<!--", "$$", "$$ ", "[", "[1", "](", ">", "\n", "```", "\n```", "~~~ "]) {
    const text = `${piece.repeat(50_000 / piece.length)}a\``;
    const start = Date.now();
    readMarkdown(`${text}\n${"a\n".repeat(20000)}`);
    expect([piece, Date.now() - start < 1000]).toEqual([piece, true]);
  }
});
