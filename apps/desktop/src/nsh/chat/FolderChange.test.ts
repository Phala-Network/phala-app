import { expect, test } from "nsh/test";
import { keepEnd, keepStart } from "./FolderChange";

test("what was left out of a long line has its own mark, and the same signs in the text are written out", () => {
  const long = `⟨…⟩${"a".repeat(600)}⟨…⟩`;
  expect(keepStart(long)).toBe(`⟨U+27E8⟩…⟩${"a".repeat(197)}⟨…⟩`);
  expect(keepEnd(long)).toBe(`⟨…⟩${"a".repeat(197)}⟨U+27E8⟩…⟩`);
  expect(keepStart("a⟨…⟩")).toBe("a⟨U+27E8⟩…⟩");
});
