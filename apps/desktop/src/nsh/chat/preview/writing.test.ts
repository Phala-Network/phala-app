import { expect, test } from "nsh/test";
import { selectAll, setTextSelection, undo } from "nsh/base";
import { readReply } from "../markdown-document";
import { lettersIn, openWriting, rangeOf, sourcePositions } from "./writing";

const LETTER = `Dear Mr. Wang,

Hello! The **water heater** has had no hot water since Monday_morning, and I tried [1] twice.

* Wednesday
* Thursday

| Day | Time |
|:--|--:|
| Wed | 2 < 3 |

Setext title
============

Thank you, [Your Name]!
__Chen__`;

/** Writes at the end of the block that has this text. */
function typeAfter(writing: NonNullable<ReturnType<typeof openWriting>>, text: string, typed: string) {
  const at = writing.session.textBetween(0, undefined, "\n").indexOf(text);
  expect(at >= 0).toBe(true);
  // The place of a letter: found by trying, as blocks count too.
  const size = writing.session.characters("nodeSize");
  for (let from = 1; from < size; from++) {
    if (writing.session.textBetween(from, from + text.length, "\n") !== text) continue;
    writing.session.run(setTextSelection(from + text.length));
    return writing.session.insertContent(typed);
  }
}

test("a document that is only looked at keeps every letter, and a change only changes its own block", () => {
  const writing = openWriting(LETTER)!;
  expect(writing.read()).toBe(LETTER);
  typeAfter(writing, "Dear Mr. Wang,", " hello");
  expect(writing.read()).toBe(LETTER.replace("Wang,", "Wang, hello"));
  typeAfter(writing, "Wednesday", " or so");
  expect(writing.read()).toBe(LETTER.replace("Wang,", "Wang, hello").replace("* Wednesday\n* Thursday", "- Wednesday or so\n- Thursday"));
  writing.dispose();
});

/** Each is a text, where something is typed behind, what, and what the text is then. What was not touched keeps its letters. */
const KEPT: readonly (readonly [text: string, after: string, typed: string, now?: string])[] = [
  ["__Equal__ words.\n\n**Equal** words.\n\n__Equal__ words.", "", ""],
  ["* a_b *c*\n* d\n  + e\n  + f\n\n\n1) one\n2) two", "one", " more", "* a_b *c*\n* d\n  + e\n  + f\n\n\n1. one more\n2. two"],
  ["# Title\nDirectly below it.\n\n\n\nFar below.  \n", "Directly below", "", undefined],
  ["```js\nconst a_b = `$x$`;\n\n\nb\n```\nAfter it", "After", " all", "```js\nconst a_b = `$x$`;\n\n\nb\n```\n\nAfter all it"],
  ["**Steps:**\n* a\n* b\n\nfile_name", "file_name", "s", "**Steps:**\n* a\n* b\n\nfile\\_names"],
  ["One\r\n\r\nTwo __three__\r\n", "One", "s", "Ones\r\n\r\nTwo __three__\r\n"],
  ["Dear [Your Name], see [1] and `\\[x\\]`.\n__Chen__", "Dear", " old", "Dear old [Your Name], see [1] and `\\[x\\]`.\n**Chen**"],
  ["> a __quote__\n> that goes on\n\nEnd", "End", "!", "> a __quote__\n> that goes on\n\nEnd!"],
  ["A price of $5 and $10, a \\* star, 1\\. and a_b_c [1].\n\nEnd", "End", "s"],
  ["Line one  \nline two\\\nline __three__\n\nEnd", "End", "s"],
];
test("what was not touched keeps its letters, and what was changed means what it shows", () => {
  for (const [text, after, typed, now] of KEPT) {
    const writing = openWriting(text)!;
    expect(writing.read()).toBe(text);
    if (typed) {
      typeAfter(writing, after, typed);
      expect(writing.read()).toBe(now ?? text.replace(after, () => after + typed));
    }
    writing.dispose();
  }
});

// The reviewer's fifth case.
test("nothing of one document comes into another, whatever letters somebody types", () => {
  openWriting("Here $private_987$ x")?.dispose();
  for (const typed of ["\uE0000\uE001", "$x_1$ and <b>", "[x] and [ ] and [a]"]) {
    const writing = openWriting("Hello")!;
    writing.session.run(setTextSelection(6));
    writing.session.insertContent(typed);
    expect(writing.session.textBetween(1, 6 + typed.length)).toBe(`Hello${typed}`);
    // Whoever reads it sees the same letters.
    expect(readReply(writing.read()).blocks).toEqual([{ type: "paragraph", content: [{ type: "text", text: `Hello${typed}` }] }]);
    writing.dispose();
  }
  for (const text of ["~~~tex\n$x_1$\n~~~\n\nEnd", "Code:\n\n    $x$\n\nEnd"]) {
    const writing = openWriting(text)!;
    typeAfter(writing, "End", "s");
    expect(writing.read()).toBe(`${text}s`);
    writing.dispose();
  }
});

test("a letter with a table and formulas stays formatted when the text around them changes", () => {
  const letter = "# Area\n\n| Side | Length |\n|---|---|\n| A | 3 |\n\nUse $x_1$ here.\n\n$$\nS = a \\times b\n$$";
  const writing = openWriting(letter);
  if (!writing) throw new Error("Expected a formatted letter");
  typeAfter(writing, "Use", " only");
  typeAfter(writing, "here", " now");
  const typed = letter.replace("Use $x_1$ here", "Use only $x_1$ here now");
  expect(writing.read()).toBe(typed);
  const revised = typed.replace("Use only", "Take").replace("x_1", "y_{12}");
  expect(writing.revise(revised)).toBe(true);
  expect(writing.read()).toBe(revised);
  writing.session.run(undo());
  expect(writing.read()).toBe(typed);
  const reopened = openWriting(writing.read());
  expect(reopened?.read()).toBe(typed);
  reopened?.dispose();
  writing.dispose();
});

test("a formula in a passage goes to the model with its exact source and comes back as one undoable edit", () => {
  const text = "Use \\( x_1 \\) twice, then $x_1$.";
  const writing = openWriting(text);
  if (!writing) throw new Error("Expected a formatted paragraph");
  const { session } = writing;
  expect(session.getText()).toBe(text);
  session.run(setTextSelection(5, 12));
  const passage = writing.passage();
  if (!passage) throw new Error("Expected a selection");
  expect(passage.text).toBe("\\( x_1 \\) twice");
  expect(writing.replace("$z^2$ once", passage)).toBe(true);
  expect(writing.read()).toBe("Use $z^2$ once, then $x_1$.");
  session.run(undo());
  expect(writing.read()).toBe(text);
  writing.dispose();
});

test("a display formula is part of a selected passage even if it is its last block", () => {
  const text = "The total is\n\n$$x+y$$";
  const writing = openWriting(text);
  if (!writing) throw new Error("Expected a formatted equation");
  writing.session.run(selectAll());
  expect(writing.passage()?.text).toBe(text);
  writing.dispose();
});

test("a model changing two lines leaves formulas just outside the selection intact", () => {
  const writing = openWriting("$x$First\n\nLast$y$");
  if (!writing) throw new Error("Expected two paragraphs");
  writing.session.run(setTextSelection(2, 13));
  const passage = writing.passage();
  if (!passage) throw new Error("Expected a passage");
  expect(passage.text).toBe("First\n\nLast");
  expect(writing.replace("Next", passage)).toBe(true);
  expect(writing.read()).toBe("$x$Next$y$");
  writing.dispose();
});

test("currency and code stay literal next to a formula, including in a table", () => {
  for (const text of ["Pay $5 for $x$ today.", "Use `$x$` or $x$ today.", "| Cost |\n|---|\n| $x$ today |", "See today.\n\\[a \\times b\\]\nDone.", "See today.\n$$x^2$$\nDone."]) {
    const writing = openWriting(text);
    if (!writing) throw new Error(text);
    typeAfter(writing, "today", " only");
    expect(readReply(writing.read()).blocks).toEqual(readReply(text.replace("today", "today only")).blocks);
    writing.dispose();
  }
});

test("what the editor cannot hold as it is opens as its source", () => {
  for (const text of ["$x$ and ![a](https://x.test/a.png)", "A fact[^1].\n\n[^1]: Its note.", "See [the page][p].\n\n[p]: https://x.test", "x<sub>2</sub>", "<details><summary>More</summary>x</details>", "| a |\n|---|\n| b<br>c |",
    "![a](https://x.test/a.png)", "Words ![a](https://x.test/a.png) go on", "[![a](https://x.test/a.png)](https://x.test)", "- item ![a][1]\n\n[1]: https://x.test/a.png", '<img src="https://x.test/a.png">', "| a |\n|---|\n| ![a](https://x.test/a.png) |", "x".repeat(300_001)]) expect([text.slice(0, 80), openWriting(text)]).toEqual([text.slice(0, 80), undefined]);
  // Nor does it come in with what a model wrote.
  const writing = openWriting("Hello")!;
  expect([writing.replace("![b](https://x.test/b.png)", { from: 1, to: 1 }), writing.replace("$x$ ![b](https://x.test/b.png)", { from: 1, to: 1 }), writing.read()]).toEqual([false, false, "Hello"]);
  writing.dispose();
});

test("of two equal paragraphs the one that was touched is changed", () => {
  const writing = openWriting("__Equal__ words.\n\n**Equal** words.")!;
  // At the end of the second.
  writing.session.run(setTextSelection(writing.session.characters("nodeSize") - 1));
  const end = writing.session.selection as { head: number };
  writing.session.insertContent("!");
  expect([end.head > 15, writing.read()]).toEqual([true, "__Equal__ words.\n\n**Equal** words.!"]);
  writing.dispose();
});

test("code, lists and quotes with empty lines stay whole", () => {
  for (const text of ["```js\na\n\n\nb\n```\n\nend", "- a\n\n  more\n\n- b\n\nend", "> a\n>\n> b\n\nend", "1. one\n\n2. two\n\n   ```\n   x\n\n   y\n   ```", "", "a\n\n\n\nb"]) {
    const writing = openWriting(text);
    expect(writing?.read()).toBe(text);
  }
});

test("a passage goes to the model as Markdown, and what comes back stands in its place as one step", () => {
  const writing = openWriting("# The letter\n\nPlease send **somebody** soon. I am at home.\n\nThank you.")!;
  const from = 13;
  expect(writing.session.textBetween(from, from + 6)).toBe("Please");
  writing.session.run(setTextSelection(from, from + 26));
  const passage = writing.passage()!;
  expect(passage.text).toBe("Please send **somebody** soon.");
  expect([passage.before.includes("The letter"), passage.after.includes("Thank you.")]).toEqual([true, true]);
  writing.replace("Could you send *someone*?", { from, to: from + 26 });
  expect(writing.read()).toBe("# The letter\n\nCould you send *someone*? I am at home.\n\nThank you.");
  // Of a heading only the words, so that it stays one.
  writing.session.run(setTextSelection(1, 11));
  expect(writing.passage()!.text).toBe("The letter");
  writing.replace("My letter", { from: 1, to: 11 });
  expect(writing.read().startsWith("# My letter\n\n")).toBe(true);
  writing.dispose();
});

test("after a change the cursor stands behind it, and not in what follows", () => {
  const writing = openWriting("One.\n\nPlease come.\n\n| a |\n|---|\n| b |")!;
  // All of the paragraph, as three presses select it.
  writing.session.run(setTextSelection(7, 19));
  expect(writing.passage()!.text).toBe("Please come.");
  writing.replace("Could you come soon?", { from: 7, to: 19 });
  expect(writing.read()).toBe("One.\n\nCould you come soon?\n\n| a |\n|---|\n| b |");
  expect(rangeOf(writing.session)).toEqual({ from: 27, to: 27 });
});

test("the room around a chosen passage stays, and the change is one step of its own", () => {
  const writing = openWriting("Please come here. It costs 9 now.")!;
  const typed = typeAfter(writing, "here.", " Soon.");
  expect(typed).toBe(true);
  // "come " with the room behind it.
  writing.session.run(setTextSelection(8, 13));
  const passage = writing.passage()!;
  expect([passage.text, passage.from, passage.to]).toEqual(["come", 8, 12]);
  writing.replace("go", passage);
  expect(writing.read()).toBe("Please go here. Soon. It costs 9 now.");
  writing.session.insertContent("od");
  writing.session.run(undo());
  expect(writing.read()).toBe("Please go here. Soon. It costs 9 now.");
  writing.session.run(undo());
  expect(writing.read()).toBe("Please come here. Soon. It costs 9 now.");
  writing.session.run(undo());
  expect(writing.read()).toBe("Please come here. It costs 9 now.");
  writing.dispose();
});

test("at the limit nothing more goes in, and a text that does not fit is refused whole", () => {
  const writing = openWriting("x".repeat(99_990))!;
  expect([writing.replace("y".repeat(11), { from: 1, to: 1 }), writing.session.characters()]).toEqual([false, 99_990]);
  expect([writing.replace("y".repeat(10), { from: 1, to: 1 }), writing.session.characters()]).toEqual([true, 100_000]);
  writing.dispose();
});

const markedAtLimit = `**${"a".repeat(200)}** `.repeat(497).trim();

test("the editor counts the letters near the limit without the Markdown signs", () => {
  const marked = openWriting(markedAtLimit);
  expect(marked?.session.characters()).toBe(201 * 497 - 1);
  marked?.dispose();
});

test("the length check reads Markdown only when the source exceeds the limit", () => {
  expect([lettersIn(markedAtLimit), lettersIn("**a**")]).toEqual([201 * 497 - 1, 5]);
});

test("everything selected is the whole document, and one step to undo", () => {
  for (const text of ["# Letter\n\nDear Mr. Wang", "- one\n- two", "Hello"]) {
    const writing = openWriting(text)!;
    writing.session.run(selectAll());
    const passage = writing.passage()!;
    expect(passage.text).toBe(text);
    expect([writing.replace("New", passage), writing.read()]).toEqual([true, "New"]);
    writing.session.run(undo());
    expect(writing.read()).toBe(text);
    writing.dispose();
  }
});

test("a line break that a model writes into a cell is still there when it is opened again", () => {
  const writing = openWriting("| a |\n|---|\n| left |")!;
  typeAfter(writing, "left", "");
  const { to } = rangeOf(writing.session);
  expect(writing.replace("A **B\nC** D", { from: to - 4, to })).toBe(true);
  const again = openWriting(writing.read())!;
  expect(again.session.textBetween(0, undefined, "\n")).toBe("a\nA B\nC D");
  writing.dispose();
  again.dispose();
});

test("a chat edit leaves the cursor after the user's text and has its own Undo", () => {
  const writing = openWriting(LETTER);
  if (!writing) throw new Error("Expected an editable letter");
  const { session } = writing;
  typeAfter(writing, "Thank you,", " again");
  const typed = writing.read();
  const shortened = typed.replace("Dear Mr. Wang,", "Hi,");
  const cursor = rangeOf(session).from;
  expect(writing.revise(shortened)).toBe(true);
  expect(writing.read()).toBe(shortened);
  expect(rangeOf(session).from).toBe(cursor - 11);
  session.run(undo());
  expect(writing.read()).toBe(typed);
  expect(rangeOf(session).from).toBe(cursor);
  expect(writing.revise("A new letter.\n\nThanks.\n")).toBe(true);
  expect(writing.read()).toBe("A new letter.\n\nThanks.\n");
  session.run(undo());
  expect(writing.read()).toBe(typed);
  writing.dispose();
});

test("the cursor stays in the same words through Markdown escapes, formatting and repeated text", () => {
  const source = "# Sign\n\n**Kim** writes.\n\n**Kim** writes file\\_name 🙂 here.";
  const writing = openWriting(source);
  if (!writing) throw new Error("Expected a rich document");
  const map = sourcePositions(writing.session, source);
  // Drop both edges of the document and the closing edge of the last paragraph.
  const end = writing.session.characters("nodeSize") - 3;
  for (const tail of ["name 🙂 here.", " here.", "."]) {
    const rich = end - tail.length;
    expect(writing.session.textBetween(rich, end)).toBe(tail);
    const plain = source.length - tail.length;
    expect(map.plain(rich)).toBe(plain);
    expect(map.rich(plain)).toBe(rich);
  }
  writing.dispose();
});
