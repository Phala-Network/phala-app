import { type TextViewBlock, TextView } from "nsh/base";
import { expect, test } from "nsh/test";
import { createLiveText, liveText } from "./engine/live-text";
import { createStretches, FADE, fadedIn, growingDocument, lettersIn, type Piece, thinned } from "./growing-document";
import { heavyWhileWritten, isHeavy, readMarkdown } from "./markdown-document";

const REPLY = `First **bold** words.

## A title

1. One

   \`\`\`ts
   const a = 1;

   Not the end.
   \`\`\`

2. Two

Then a [link](https://example.com) and $x^2$ [7].

$$
a
b
$$

| A | B |
| --- | --- |
| 1 | 2 |

Last words.`;
const SOURCES = [{ n: 7, url: "https://example.com", title: "Example" }];

/** Reads a text as it grows, and then once more when it is whole. */
function grown(text: string, { least = 0, step = 3, sources = [] as typeof SOURCES } = {}) {
  const document = growingDocument(least);
  const live = createLiveText();
  const seen: Piece[] = [];
  for (let end = 1; end < text.length + step; end += step) {
    const pieces = document.grow(live.read(text.slice(0, end)), [...sources])?.pieces ?? [];
    // A finished piece stays the same object, so its view has nothing to do.
    seen.forEach((piece, index) => { if (pieces[index] !== piece) throw new Error(`Piece ${index} changed at ${end} of ${JSON.stringify(text)}`); });
    seen.splice(0, seen.length, ...pieces.slice(0, -1));
  }
  const all = document.finish(text, sources)!;
  return { all, kept: seen.filter((piece, index) => all.pieces[index] === piece).length, of: seen.length };
}
const blocksOf = ({ all }: ReturnType<typeof grown>) => all.pieces.flatMap(({ document }) => document.blocks);

test("read in pieces while it grows, a text is what it is when read in one go", () => {
  const read = grown(REPLY, { sources: SOURCES });
  expect(blocksOf(read)).toEqual(readMarkdown(REPLY, SOURCES).blocks);
  expect([read.kept, read.of]).toEqual([3, 3]);
  expect(read.all.letters).toBe(lettersIn(readMarkdown(REPLY, SOURCES).blocks));
});

test("whatever its end makes of the text before, the finished reply is the whole of it", () => {
  const PROSE = "Some words before it. ".repeat(80);
  for (const text of [
    `${PROSE}\n\n> \`\`\`\n> quoted\n\n\`\`\`\nOne\n\nSecond **bold**\n\`\`\``,
    "See [here][id].\n\nMore words.\n\n> [id]: https://example.com", "See [here][id].\n\nMore words.\n\n- [id]: https://example.com",
    "A note[^1].\n\nMore words.\n\n> [^1]: The note.", "A note[^1].\n\nMore words.\n\n[^1]: The note.", "See [a b].\n\nMore words.\n\n[a\nb]: https://example.com",
    "# Same\n\nMore words.\n\n# Same\n\nLast.", "<div>\n\nIn it.\n\nStill in it.\n\n</div>", "In Bash, `$$` is the process.\n\nNext words.",
  ]) {
    const whole = TextView.parse(text);
    const read = grown(text, { step: 7 });
    expect(blocksOf(read)).toEqual(readMarkdown(text).blocks);
    expect(read.all.pieces.at(-1)!.document.footnotes ?? []).toEqual(whole.footnotes ?? []);
  }
});

test("parts put together in any way are taken apart only where the whole text is", () => {
  const PARTS = [
    "Plain words here.", "## Title", "- one\n- two", "- one\n\n- two", "1. one\n\n   more of it", "1. one\n   ```js\n   a\n\n   b\n   ```", "> quoted\n> words", "> ```\n> a", "> - a\n>   ```\n>   b",
    "```\ncode\n\nmore\n```", "~~~ts\n```\n~~~", "  ```\n  a\n  ```", "    four spaces", "| a | b |\n| - | - |\n| 1 | 2 |", "$$\nx\n$$", "$$x$$", "Price $5 and $6.", "*emphasis* at once", "**Bold** at once",
    "- a\n```\nbare\n\nWords in code\n```", "10. ten\n    ```\n    a\n    ```", "- a\n  - b\n    ```\n    c", "---", "Words\n---", "`$$` in a line", "“Quote” first",
  ];
  let seed = 11;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  let of = 0;
  for (let time = 0; time < 250; time++) {
    const text = Array.from({ length: 6 }, () => PARTS[Math.floor(random() * PARTS.length)]!).join(random() < 0.2 ? "\n" : "\n\n");
    const read = grown(text, { step: 11 });
    if (read.kept !== read.of) throw new Error(`Taken apart where it is not certain: ${JSON.stringify(text)}`);
    expect(blocksOf(read)).toEqual(readMarkdown(text).blocks);
    of += read.of;
  }
  expect(of > 100).toBe(true);
});

test("a long end that cannot be taken apart is not read anew in each frame, and small texts stay one piece", () => {
  expect(growingDocument().grow(liveText(`- ${"a word ".repeat(1500)}`))).toBe(undefined);
  expect(growingDocument().grow(liveText(REPLY))!.pieces.length).toBe(1);
  const table = `${"Some prose ".repeat(965)}\n\n| a | b |\n| --- | --- |\n|one|two`;
  expect(isHeavy(table)).toBe(false);
  const from = performance.now();
  const document = growingDocument();
  const live = createLiveText();
  for (let time = 0; time < 30; time++) document.grow(live.read(table + "x".repeat(time)));
  expect(performance.now() - from < 2000).toBe(true);
});

test("another text of the same length is asked about anew", () => {
  const ask = heavyWhileWritten();
  const light = "word ".repeat(818);
  const heavy = `${"> ".repeat(120)}a\n`.repeat(20).slice(0, light.length).padEnd(light.length, "x");
  expect(ask(light)).toBe(false);
  expect(isHeavy(heavy)).toBe(true);
  expect(ask(heavy)).toBe(true);
});

test("new letters come in softly, in the color of their place, and older ones stay as they are", () => {
  const blocks: TextViewBlock[] = [
    { type: "paragraph", content: [{ type: "text", text: "Old" }] },
    { type: "paragraph", content: [{ type: "text", text: "Old new" }, { type: "link", url: "https://example.com", content: [{ type: "text", text: "link" }] }] },
  ];
  const stretches = createStretches();
  stretches.of(7, 0);
  const young = stretches.of(14, 1000);
  const shown = fadedIn({ document: { blocks }, from: 0 }, young, 1000 + FADE / 2, { text: "#000000ff", link: "#00ff00ff", muted: "#808080ff" }).blocks;
  expect(shown[0]).toBe(blocks[0]);
  expect(shown[1]).toEqual({ type: "paragraph", content: [
    { type: "text", text: "Old " }, { type: "textStyle", color: "#000000bf", content: [{ type: "text", text: "new" }] },
    { type: "link", url: "https://example.com", content: [{ type: "textStyle", color: "#00ff00bf", content: [{ type: "text", text: "link" }] }] },
  ] });
  // The end of a paragraph goes on coming in while the next one begins.
  expect(fadedIn({ document: { blocks: [blocks[0]!] }, from: 5 }, young, 1000 + FADE / 2, { text: "#000000ff", link: "", muted: "" }).blocks).toEqual([
    { type: "paragraph", content: [{ type: "text", text: "Ol" }, { type: "textStyle", color: "#000000bf", content: [{ type: "text", text: "d" }] }] },
  ]);
  expect(stretches.of(14, 1000 + FADE)).toEqual([]);
  // Stopped: nothing comes in softly any more.
  expect(stretches.of(40, 1000 + FADE, false)).toEqual([]);
  expect(thinned("#11223380", 0.5)).toBe("#11223340");
});
