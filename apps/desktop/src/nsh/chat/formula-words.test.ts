import { expect, test } from "nsh/test";
import { wordsOf } from "./formula-words";

const nested = (times: number, around: (inner: string) => string) => Array.from({ length: times }).reduce<string>(around, "x");

test("a formula is put into words", () => {
  expect(wordsOf("ax^2 + bx + c = 0")).toBe("a, x, squared, plus, b, x, plus, c, equals, 0");
  expect(wordsOf("a \\neq b")).toBe("a, does not equal, b");
  expect(wordsOf("\\frac{1}{\\sigma\\sqrt{2\\pi}} e^{-\\frac{(x-\\mu)^2}{2\\sigma^2}}")).toContain("start fraction, 1, divided by");
});

test("the TeX stays where the words would be wrong or are missing", () => {
  for (const tex of ["a \\not= b", "\\text{softmax}(z)", "\\begin{matrix} a & b \\end{matrix}", "\\unknown{x}", "50\\% \\text{ of } \\# 3"]) expect(wordsOf(tex)).toBe(tex);
});

// Without a limit, 24 levels take seconds and each further one twice as long.
test("a formula that would freeze the page stays TeX", () => {
  for (const tex of [
    nested(24, (inner) => `x^{${inner}}`),
    nested(38, (inner) => `x^{${inner}}`),
    `\\def\\a#1{x^{#1}}${nested(36, (inner) => `\\a{${inner}}`)}`,
    `\\let\\p^${nested(28, (inner) => `x\\p{${inner}}`)}`,
    nested(11, (inner) => `\\overset{${inner}}y`),
    `\\def\\a{${"x".repeat(100)}}${"\\a".repeat(20)}`,
    `\\def\\a{xx}${"\\edef\\a{\\a\\a}".repeat(11)}\\a`,
    "\\def\\a{\\a\\a}\\a",
    "\\def\\a#1{\\a{#1#1#1#1#1}}\\a{x}",
    "\\newcommand{\\a}[1]{\\a{#1#1#1#1#1}}\\a{x}",
    "\\def\\a{xx}\\def\\b{\\a\\a}\\def\\c{\\b\\b}\\def\\d{\\c\\c}\\def\\e{\\d\\d}\\e",
    "x^2+".repeat(5000),
  ]) expect(wordsOf(tex)).toBe(tex);
});
