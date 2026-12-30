import { expect, test } from "nsh/test";
import { setLocale } from "nsh/i18n";
import { t, type TextKey } from "./i18n";
import en from "./locales/en.json" with { type: "json" };
import zh from "./locales/zh.json" with { type: "json" };

const holes = (text: string) => [...text.matchAll(/%\{(\w+)\}/g)].map(([, name]) => name).sort();

test("both languages have the same texts with the same values in them", () => {
  expect(Object.keys(zh)).toEqual(Object.keys(en));
  for (const key of Object.keys(en) as TextKey[]) expect([key, holes(zh[key])]).toEqual([key, holes(en[key])]);
});

test("every Chinese reads Chinese, and any other language English", () => {
  for (const [locale, text] of [["zh-CN", "新聊天"], ["zh-TW", "新聊天"], ["zh-Hans-CN", "新聊天"], ["en-GB", "New chat"], ["fr", "New chat"]] as const) {
    setLocale(locale);
    expect([locale, t("page.newChat")]).toEqual([locale, text]);
  }
  setLocale(null);
});
