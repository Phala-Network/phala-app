import { expect, test } from "nsh/test";
import { hiddenIn, marked, shownPath } from "./hidden";

test("a mark takes the place of each hidden character, also of one that takes two units", () => {
  expect(marked("a\u200bb\tc\u202ed\r\ne")).toBe("a⟨U+200B⟩b⇥c⟨U+202E⟩d⟨U+000D⟩\ne");
  const tag = "x\u{e0041}y";
  expect(hiddenIn(tag)).toEqual([1]);
  expect(marked(tag)).toBe("x⟨U+E0041⟩y");
  expect(marked("Ünï 😀 中文 a b\n")).toBe("Ünï 😀 中文 a b\n");
});

test("a mark never looks like the same signs typed in the text", () => {
  for (const [hidden, typed] of [["A\tB", "A⇥B"], ["A\u200bB", "A⟨U+200B⟩B"]] as const) expect(marked(hidden)).not.toBe(marked(typed));
  expect(marked("⇥ ↵ ⟨U+200B⟩ ⟨…⟩")).toBe("⟨U+21E5⟩ ⟨U+21B5⟩ ⟨U+27E8⟩U+200B⟩ ⟨U+27E8⟩…⟩");
  expect(marked("⟨x⟩")).toBe("⟨x⟩");
  // Nothing to wonder about.
  expect(hiddenIn("⇥⟨U+200B⟩")).toEqual([]);
});

test("each name of a path keeps its own direction, and the folders their order", () => {
  expect(shownPath("Work/a  b.txt")).toBe("Work/a  b.txt");
  expect(shownPath("Work/יוני/3.pdf")).toBe("\u2068Work\u2069/\u2068יוני\u2069/\u20683.pdf\u2069");
  // Two names may differ in nothing else.
  expect(shownPath("9\u202fAM")).toBe("9⟨U+202F⟩AM");
  expect(shownPath("9\u00a0AM")).toBe("9⟨U+00A0⟩AM");
});
