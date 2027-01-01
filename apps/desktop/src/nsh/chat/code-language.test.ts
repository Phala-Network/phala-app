import { expect, test } from "nsh/test";
import { coloredAs } from "./code-language";

test("code with comments stays plain in JavaScript and in the languages that contain it", () => {
  for (const [language, name] of [["js", "js"], ["JavaScript", "javascript"], ["mjs", "mjs"], ["js,ignore", "js"], ["html", "html"], ["vue", "vue"], ["Markdown", "markdown"], ["php", "php"], ["mdx", "mdx"], ["gfm", "gfm"], ["js{1,3}", "js"], ["{.js}", "js"]] as const) {
    expect(coloredAs(language, "a = 1 /* b */")).toBe(undefined);
    expect(coloredAs(language, "a = 1 // b")).toBe(name);
  }
  for (const language of ["ts", "tsx", "css", "rust", "c++", "c#"]) expect(coloredAs(language, "a = 1 /* b */")).toBe(language);
  expect(coloredAs("scala", "@a class B")).toBe(undefined);
  expect(coloredAs("scala", "class B")).toBe("scala");
});

test("a name that is not in the list gives no colors", () => {
  for (const language of [
    undefined, "", " js", "js\u0085x", "\u0085js", "js\u00a0x", "js\u200b", "\ufeffjs", "js\tx", "j\u017f", "SQL (Rails)".replace(" ", "\u00a0"), "Literate Haskell", "Graphviz (DOT)", "constructor", "nothing",
    "{}", "{.}", "{1,3}", "1", "{\u0085js}", "{{js}",
  ]) expect(coloredAs(language, "a")).toBe(undefined);
  // Its first word alone, and not the set of rules with the whole name.
  expect(coloredAs("SQL (Rails)", "a /* b */")).toBe("sql");
});
