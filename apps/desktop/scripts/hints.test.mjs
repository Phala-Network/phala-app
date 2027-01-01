// NSH shows no plain text as a `tooltip`, only an element: the shared `Hint`. Its types take both.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

const root = path.resolve(import.meta.dirname, "../src/nsh");
/** An element, by itself or on a condition, or the `tooltip` that a component is given. */
const SHOWN = /^\{(?:[^<"'`]*\? (?:undefined : )?)?<\w(?!.*\/> : (?!undefined))|^\{props\.tooltip\}/;
const plainIn = (code) => [...code.matchAll(/\btooltip=(.*)/g)].map(([, value]) => value).filter((value) => !SHOWN.test(value));

test("every tooltip is an element", () => {
  const files = globSync("**/*.tsx", { cwd: root });
  assert.ok(files.length > 50);
  assert.deepEqual(files.flatMap((file) => plainIn(readFileSync(path.join(root, file), "utf8")).map((value) => `${file}: ${value}`)), []);
});

test("the check finds plain texts and leaves elements alone", () => {
  const plain = ['"Add"', '{t("common.add")}', "{name()}", "{props.on ? undefined : name()}", '{props.on ? t("a") : <Hint label="b" />}', '{props.on ? <Hint label="b" /> : name()}'];
  assert.deepEqual(plain.filter((value) => plainIn(`<View tooltip=${value}`).length === 0), []);
  const elements = ['{<Hint label={t("a")} />}', "{props.on ? undefined : <Hint label={name()} />}", "{a() != null && Number(a()) > 0 ? <Hint label={b()} /> : undefined}", "{props.tooltip}"];
  assert.deepEqual(elements.filter((value) => plainIn(`<View tooltip=${value}`).length > 0), []);
});
