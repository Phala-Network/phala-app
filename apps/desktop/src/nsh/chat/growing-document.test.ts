import { type TextViewBlock, TextView } from "nsh/base";
import { expect, test } from "nsh/test";
import { openDisplay, settledEnd } from "./engine/markdown";
import { createStretches, FADE, fadedIn, growingDocument, type Piece, thinned } from "./growing-document";

const REPLY = `First **bold** words.

## A title

1. One

   \`\`\`ts
   const a = 1;

   Not the end.
   \`\`\`

2. Two

Then a [link](https://example.com) and $x^2$.

$$
a

b
$$

| A | B |
| --- | --- |
| 1 | 2 |

Last words.`;

const SOURCES = [{ n: 7, url: "https://example.com", title: "Example" }];

test("read in pieces while it grows, a text is what it is when read in one go", () => {
  const read = growingDocument(0);
  const seen: Piece[] = [];
  for (let end = 1; end <= REPLY.length; end += 3) {
    const { pieces } = read(REPLY.slice(0, end), true, [...SOURCES])!;
    // A finished piece stays the same object, so its view has nothing to do.
    seen.forEach((piece, index) => { if (pieces[index] !== piece) throw new Error(`Piece ${index} changed at ${end}`); });
    seen.splice(0, seen.length, ...pieces.slice(0, -1));
  }
  expect(seen.length).toBe(3);
  expect(read(REPLY, false, SOURCES)!.pieces.flatMap(({ document }) => document.blocks)).toEqual(TextView.parse(REPLY).blocks);
});

test("what names a link or opens a tag for blocks is read with all before it", () => {
  const read = growingDocument();
  const text = "See [this][1] now.\n\nMore words.\n\n[1]: https://example.com";
  for (let end = 1; end < text.length; end += 5) read(text.slice(0, end), true);
  expect(read(text, false)!.pieces).toEqual([{ document: TextView.parse(text), from: 0 }]);
  expect(growingDocument()("<details>\n\nIn it.\n\nStill in it.", true)!.pieces.length).toBe(1);
  expect(growingDocument()(`<div>\n\n${"A paragraph.\n\n".repeat(1000)}`, true)).toBe(undefined);
});

test("a text settles only where nothing that follows belongs to it", () => {
  for (const open of ["One", "One\n\n", "One\n\n- two", "- One\n\n  two", "```\na\n\nb", "$$\na\n\nb", "1. a\n\n2"]) expect(settledEnd(open)).toBe(0);
  expect(settledEnd("One\n\nTwo")).toBe(5);
  expect(settledEnd("```\na\n```\n\n# Two")).toBe(11);
});

test("a formula on lines of its own comes when it is whole", () => {
  expect(openDisplay("One\n\n$$\nx = 1")).toBe("One\n\n");
  expect(openDisplay("One\n\n\\[ x")).toBe("One\n\n");
  for (const whole of ["One\n\n$$\nx\n$$\n\nTwo", "$$x$$ and", "\\[x\\] and", "```\n$$\nx", "A price of $5"]) expect(openDisplay(whole)).toBe(whole);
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
  expect(thinned("#11223380", 0.5)).toBe("#11223340");
});
