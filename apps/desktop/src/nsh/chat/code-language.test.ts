import { expect, test } from "nsh/test";
import { coloredAs } from "./code-language";

test("code with comments stays plain in JavaScript and in the languages that contain it", () => {
  for (const language of ["js", "JavaScript", "mjs", "js,ignore", "html", "vue", "Markdown", "php"]) {
    expect(coloredAs(language, "a = 1 /* b */")).toBe(undefined);
    expect(coloredAs(language, "a = 1 // b")).toBe(language);
  }
  for (const language of ["ts", "tsx", "css", "rust"]) expect(coloredAs(language, "a = 1 /* b */")).toBe(language);
  expect(coloredAs(undefined, "/* b */")).toBe(undefined);
});
