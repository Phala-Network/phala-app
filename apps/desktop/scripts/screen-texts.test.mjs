// A text on a screen comes from the locale files. This finds the ones written into the code.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

const root = path.resolve(import.meta.dirname, "../src/nsh");
/** Names, which are the same in every language. */
const NAMES = new Set(["Phala", "GitHub", "TEE", "JavaScript", "Python", "cURL", "JavaScript · Python · cURL", "https://", "English", "简体中文", "phala-ai web-ui password show"]);
const PROPS = "label|title|text|placeholder|description|accessibilityLabel|accessibilityHint|tooltip|message|summary|detail|confirmLabel|cancel";
const PLACES = [
  // label="Add", title: "Add", text={`${count} chats`}
  new RegExp(`\\b(?:${PROPS})(?:=\\{?|: )(["\`])(.*?)\\1`, "g"),
  /\b(?:notify|failure|AuthoredError)\((["`])(.*?)\1/g,
  // <Text>Add</Text>
  /<(\w+)\b[^<>]*>\s*([^<>{}]*?)\s*<\/\1>/g,
];
/** Words, but neither a key such as `common.add` nor one lower-case word, which names a state. */
const isText = (text) => /\p{L}/u.test(text) && !/^[\w.-]*$/.test(text) || /^\p{Lu}/u.test(text);
const textsIn = (code) => PLACES.flatMap((place) => [...code.matchAll(place)].map((match) => match[2].replace(/\$\{(.*\}|.*$)|\\n/g, "")))
  .filter(isText).map((text) => text.replace(/^[\s·–:]+|[\s·–:]+$/g, "")).filter((text) => !NAMES.has(text));

test("every text on a screen comes from the locale files", () => {
  const files = globSync("**/*.{ts,tsx}", { cwd: root }).filter((file) => !/(^|[\\/])(demo|engine|service)[\\/]|\.test\.|Preview/.test(file));
  assert.ok(files.length > 100);
  assert.deepEqual(files.flatMap((file) => textsIn(readFileSync(path.join(root, file), "utf8")).map((text) => `${file}: ${text}`)), []);
});

test("the check finds texts and leaves keys, states and names alone", () => {
  assert.deepEqual(textsIn('<Button label="Add" /> <Text class="p-1">Saved here</Text> title: `${count} chats` notify("已保存") new AuthoredError("Not here")'), ["Add", "chats", "已保存", "Not here", "Saved here"]);
  assert.deepEqual(textsIn('label={t("common.add")} title: "common.add" text: "waiting" title: `${t("a")}\\n${long ? `${cut}…` : ""}` <Text>{t("a")}</Text> <Text>Phala</Text>'), []);
});
