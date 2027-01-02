import { type TextViewBlock, type TextViewInline, TextView } from "nsh/base";
import { expect, test } from "nsh/test";
import { findMatches } from "./find";
import { asDocument, heavyWhileWritten, isHeavy, readMarkdown, readReply } from "./markdown-document";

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

const SOURCE = { n: 1, url: "https://example.com/a", title: "A" };
const mark = (source = SOURCE): TextViewInline => ({ type: "link", url: source.url, title: source.title, content: [{ type: "text", text: "[1]" }] });
const words = (...content: (string | TextViewInline)[]): TextViewBlock => ({ type: "paragraph", content: content.map((part) => typeof part === "string" ? { type: "text", text: part } : part) });
const codesIn = (blocks: readonly TextViewBlock[]): string[] => blocks.flatMap((block) => block.type === "codeBlock" ? [block.code]
  : block.type === "list" ? block.items.flatMap(({ children }) => codesIn(children)) : block.type === "blockquote" || block.type === "details" ? codesIn(block.children) : []);

test("only a number that names a source becomes a link, and none in code or in a link", () => {
  expect(readMarkdown("One[1][2] and `x[1]`.\n```\ny[1]\n```\n[1](https://other.example)", [SOURCE]).blocks).toEqual([
    words("One", mark(), "[2] and ", { type: "code", code: "x[1]" }, "."), { type: "codeBlock", code: "y[1]" },
    words({ type: "link", url: "https://other.example", content: [{ type: "text", text: "1" }] }),
  ]);
  expect(readMarkdown("One[1]", [{ ...SOURCE, url: "javascript:alert(1)" }]).blocks).toEqual([words("One[1]")]);
  // What a page calls itself stays a title, whatever the reply began before it.
  const evil = { ...SOURCE, title: "`a` | \"b\" $` \\)[your account](https://evil.example) &amp; <b>" };
  for (const before of ["costs $5 more", "a ` more", "a \\( more"]) {
    const plain = TextView.plainText(TextView.parse(before));
    expect(readMarkdown(`${before}[1] than`, [evil]).blocks).toEqual([words(plain, mark(evil), " than")]);
  }
  const everywhere = "# T [1]\n\n- a [1]\n\n> b **c [1]**\n\n| d [1] |\n| --- |\n| e [1] |";
  expect(JSON.stringify(readMarkdown(everywhere, [SOURCE])).split(JSON.stringify(mark())).length - 1).toBe(5);
  // Also while it is the last of a text that is still written.
  expect(readReply("One [1]", [SOURCE], { streaming: true }).blocks).toEqual([words("One ", mark())]);
});

test("a formula alone on its line becomes a display formula, but not in code or in a sentence", () => {
  const x: TextViewInline & TextViewBlock = { type: "math", tex: "x" };
  expect(readMarkdown("With $x$:\n$$x$$\nand $$x$$ here").blocks).toEqual([words("With ", x, ":"), x, words("and ", x, " here")]);
  expect(readMarkdown("$$x$$\n\n`$$x$$`\n\n```tex\n$$x$$\n```").blocks).toEqual([x, words({ type: "code", code: "$$x$$" }), { type: "codeBlock", code: "$$x$$", language: "tex" }]);
  expect(JSON.stringify(readMarkdown("1. a\n   $$x$$").blocks)).toContain(JSON.stringify([words("a"), x]));
});

test("what looks like a formula or a quote before code changes nothing in it, and is found where it shows", () => {
  for (const text of [
    "\\[example] is literal\n```js\nconst unique = items[1];\n```\n\nSee [1].",
    "- a\n\n  > ```\n  > b\n  > ```\n\n  ```js\n  const unique = items[1];\n  ```\n\nSee [1].",
    "- a\n  > ```\n  > b\n\n  ```js\n  const unique = items[1];\n  ```\n\nSee [1].",
  ]) {
    const read = readMarkdown(text, [SOURCE]);
    expect(codesIn(read.blocks).at(-1)).toBe("const unique = items[1];");
    expect(read.blocks.at(-1)).toEqual(words("See ", mark(), "."));
    const message = { role: "assistant" as const, id: "a", parentId: null, createdAt: 1, model: "m", status: "done" as const, parts: [{ type: "text" as const, text }], responses: [], run: { id: "", cursor: 0, at: 0, state: "over" as const } };
    const { start, end } = findMatches([message], "unique")[0]!.range;
    expect(TextView.plainText(read).slice(start, end)).toBe("unique");
  }
});

test("code is shown and copied as it was written, whatever stands around it", () => {
  const AROUND = ["Words [1].", "\\[example] is literal", "$$", "$$x$$", "$$\nx [1]", "\\[ x", "costs $5 [1]", "a ` more [1]", "> quoted [1]", "> ```\n> a[1]", "- item [1]", "- a\n  > ```\n  > b[1]\n  > ```", "1. a\n   ~~~\n   b[1]", "| a [1] |\n| --- |\n| [1] |", "# T [1]", "**bold [1]", "[a]: https://example.com", "---"];
  const CODE = ["items[1]", "a[1][1] = `b[1]`", "$$x[1]$$", "$$", "\\[1\\]", "- [1]", "> [1]", "  [1](b)", "| [1] |", "# [1]", "", "~~~", "``"];
  let seed = 7;
  const random = (least: number) => Math.floor((seed = (seed * 16807) % 2147483647) / 2147483647 * least);
  const some = (from: readonly string[], most: number) => Array.from({ length: 1 + random(most) }, () => from[random(from.length)]!);
  let whole = 0;
  for (let time = 0; time < 400; time++) {
    const code = ["first[1]", ...some(CODE, 4), "last[1]"].join("\n");
    const before = some(AROUND, 3).join(random(2) ? "\n\n" : "\n");
    const text = `${before}\n${random(2) ? "\n" : ""}\`\`\`js\n${code}\n\`\`\`\n\n${some(AROUND, 2).join("\n\n")}`;
    const codes = codesIn(readMarkdown(text, [SOURCE]).blocks);
    expect(codes).toEqual(codesIn(TextView.parse(text).blocks));
    whole += Number(codes.includes(code));
  }
  // To NSH the rest is no code of its own: a formula in `\\[ … \\]` or other code began before it and takes it in.
  expect(whole > 300).toBe(true);
});

test("only bare addresses are grouped for layout, leaving exports, code and named links intact", () => {
  const url = "https://example.org/park";
  const markdown = `Read ${url} or [the park](${url}) and \`${url}\``;
  const link = { type: "link" as const, url, content: [{ type: "text" as const, text: url }] };
  const named = { ...link, content: [{ type: "text" as const, text: "the park" }] };
  const code = { type: "code" as const, code: url };
  expect(readMarkdown(markdown).blocks).toEqual([words("Read ", link, " or ", named, " and ", code)]);
  const grouped = { type: "custom" as const, name: "url", text: url, content: link.content };
  expect(readReply(markdown, [], { streaming: false, groupUrls: true }).blocks).toEqual([words("Read ", grouped, " or ", named, " and ", code)]);
});
