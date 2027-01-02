import { expect, test } from "nsh/test";
import { hiddenIn, marked } from "./hidden";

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
