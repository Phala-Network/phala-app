import { expect, test } from "nsh/test";
import { createLiveText, liveText } from "./live-text";

const settled = (text: string) => liveText(text).settled;
const shown = (text: string) => liveText(text).shown;

test("code whose end is yet to come is told from the text before it", () => {
  expect(liveText("One\n\n```ts x\na\n\nb").code).toEqual({ from: 5, language: "ts", code: "a\n\nb" });
  expect(liveText("````md\n```ts\n```\n").code).toEqual({ from: 0, language: "md", code: "```ts\n```\n" });
  expect(liveText("```").code).toEqual({ from: 0, language: "", code: "" });
  expect(liveText("~~~ a `b`\nc").code).toEqual({ from: 0, language: "a", code: "c" });
  // The start of its end is none of it.
  expect(liveText("```\na\n``").code).toEqual({ from: 0, language: "", code: "a" });
  expect(liveText("```\na\n~~").code).toEqual({ from: 0, language: "", code: "a\n~~" });
  for (const text of ["", "One\n", "```npm install```\n\nThen", "````a``` b\n", "```\na\n```", "- one\n  ```ts\n  a", "> ```\n> a"]) expect(liveText(text).code).toBe(undefined);
});

test("a text is taken apart only where nothing that follows belongs to what is before", () => {
  expect(settled("One\n\nTwo")).toBe(5);
  expect(settled("```\na\n```\n\n# Two")).toBe(11);
  // Lists and quotes end before a word without a space.
  expect(settled("- One\n\n  ```\n  a\n  ```\n\nTwo")).toBe(24);
  expect(settled("> One\n\nTwo")).toBe(7);
  // Not behind code that is still open in them, but after the next empty line.
  expect(settled("- One\n\n  ```\n  a\n\nTwo")).toBe(0);
  expect(settled("> ```\n> a\n\nTwo\n\nThree")).toBe(16);
  for (const open of [
    "One", "One\n\n", "One\n\n- two", "- One\n\n  two", "```\na\n\nb", "$$\na\n\nb", "1. a\n\n2", "One\n\n  two",
    // A quoted block of code ends with the quote, so the bare marks begin one.
    "> ```\n> a\n\n```\nOne\n\nSecond",
    "- a\n\n  ```\n  b\n```\nOne\n\nSecond",
  ]) expect(settled(open)).toBe(0);
  // Whatever could name a link or a footnote, and a tag: from there on not at all.
  for (const open of ["> [id]: /a\n\nTwo", "- [^1]: a\n\nTwo", "[a\nb]: /a\n\nTwo", "<details>\n\nTwo", "\\[\na\n\nTwo"]) expect(settled(open)).toBe(0);
  expect(settled("One\n\nTwo [id]: /a\n\nThree")).toBe(5);
});

test("code begins also where a formula seemed to be open, and ends only at its own marks", () => {
  expect(liveText("\\[example] is literal\n```js\nitems[1]").code).toEqual({ from: 22, language: "js", code: "items[1]" });
  // In the quoted code the line with a dash is none of its marks.
  expect(shown("> ```\n> - ```\n> $$\n> x")).toBe("> ```\n> - ```\n> $$\n> x");
  expect(shown("- \\[example] is literal\n  ```js\n  items[1]")).toBe("- \\[example] is literal\n  ```js\n  items[1]");
});

test("a text that is another one is looked at anew", () => {
  const live = createLiveText();
  expect(live.read("1. One\n\nNext").settled).toBe(8);
  expect(live.read("1. One\n\n2. Two").settled).toBe(0);
});

test("a formula on lines of its own comes when it is whole, and marks within a line hide nothing", () => {
  expect(shown("One\n\n$$\nx = 1")).toBe("One\n\n");
  expect(shown("One\n\n\\[ x")).toBe("One\n\n");
  for (const whole of [
    "One\n\n$$\nx\n$$\n\nTwo", "$$x$$ and", "\\[x\\] and", "```\n$$\nx", "A price of $5 m",
    "In Bash, `$$` is the number of the process.\n\nAnd", "It costs $$ and \\[ more.\n\nAnd", "\\$$ a\n\nAnd",
    // No formula has an empty line, nor so many letters.
    "$$\n\nAnd", `$$\n${"x ".repeat(1100)}`,
  ]) expect(shown(whole)).toBe(whole);
});

/** The letters it looks at while a text comes in pieces of `step`. */
function work(text: string, step = 20) {
  const live = createLiveText();
  for (let end = step; end < text.length + step; end += step) live.read(text.slice(0, end));
  return live.looked();
}

test("each line is looked at once, and after that the last one alone", () => {
  const TABLE = "| a | b |\n| --- | --- |\n|one|two";
  const ordinary = `${"Some prose of an ordinary length, as replies have it.\n\n- a point\n- another one\n\n```ts\nconst a = 1;\n```\n\n".repeat(150)}${TABLE}`;
  expect(work(ordinary) < 6 * ordinary.length).toBe(true);
  const hostile = [
    `${"Some prose ".repeat(965)}\n\n${TABLE}`, `${"Some prose\n".repeat(965)}\n${TABLE}`, `${"\\|".repeat(5000)}\n\n|${"\\|".repeat(900)}`,
    `${"$".repeat(3000)}\n\n${"$1".repeat(900)}`, `${"`".repeat(9999)}\n\n${"` ".repeat(900)}`, "> ".repeat(5000), " ".repeat(20_000), "- ".repeat(5000), "]:\n".repeat(4000), "$$\n".repeat(4000),
  ];
  // Nor is a line without an end gone over again and again.
  expect(work("a".repeat(20_000)) < 3_000_000).toBe(true);
  for (const text of hostile) {
    // The last line can be all of the text: then it is looked at once for each piece that comes.
    const line = Math.max(...text.split("\n").map(({ length }) => length));
    expect(work(text, 200) < 4 * text.length + line * (text.length / 200 + 2)).toBe(true);
    const from = performance.now();
    for (let time = 0; time < 10; time++) liveText(text);
    expect(performance.now() - from < 1000).toBe(true);
  }
});
