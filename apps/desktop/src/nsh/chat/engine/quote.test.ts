import { expect, test } from "nsh/test";
import { passagesOf, withQuote } from "./quote";

test("a quote follows what is written, and is told apart from the words around it", () => {
  const text = `${withQuote("About this:", "first line\n\nsecond line\n")}Why?\nReally?`;
  expect(text).toBe("About this:\n\n> first line\n>\n> second line\n\nWhy?\nReally?");
  expect(passagesOf(text)).toEqual([
    { quote: false, text: "About this:" }, { quote: true, text: "first line\n\nsecond line" }, { quote: false, text: "Why?\nReally?" },
  ]);
  expect(withQuote("", "a")).toBe("> a\n\n");
});

test("one line of a list is quoted without its bullet, several keep theirs", () => {
  expect(withQuote("", "• first")).toBe("> first\n\n");
  expect(withQuote("", "• first\n• second")).toBe("> • first\n> • second\n\n");
});

test("a comparison or an arrow at the start of a line is no quote, and indentation stays", () => {
  expect(passagesOf("  >5 apples\n>=3\n  code")).toEqual([{ quote: false, text: "  >5 apples\n>=3\n  code" }]);
});
