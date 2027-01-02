import { expect, test } from "nsh/test";
import { hiddenIn, marked } from "./hidden";

test("a mark takes the place of each hidden character, also of one that takes two units", () => {
  expect(marked("a\u200bb\tc\u202ed\r\ne")).toBe("a⟨U+200B⟩b⇥c⟨U+202E⟩d⟨U+000D⟩\ne");
  const tag = "x\u{e0041}y";
  expect(hiddenIn(tag)).toEqual([1]);
  expect(marked(tag)).toBe("x⟨U+E0041⟩y");
  expect(marked("Ünï 😀 中文 a b\n")).toBe("Ünï 😀 中文 a b\n");
});
