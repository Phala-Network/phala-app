import { expect, test } from "nsh/test";
import { setLocale } from "nsh/i18n";
import { countText, sentences, t, type TextKey } from "./i18n";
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

test("counts and sentences follow the language", () => {
  const texts = () => [countText("list.unreadable", 1), countText("list.unreadable", 2048), countText("webSearch.done", 2048, { query: "tides" }), sentences(t("bin.emptyAbout"), undefined, t("erase.temporary"))];
  setLocale("en");
  expect(texts()).toEqual([
    "1 saved entry cannot be read here. It is kept as it is.", "2,048 saved entries cannot be read here. They are kept as they are.", "Searched for “tides” · 2,048 sources",
    "Every chat in the bin is deleted. It was never saved, and is taken out of this chat. This cannot be undone.",
  ]);
  setLocale("zh-CN");
  expect(texts()[3]).toEqual("回收站中的所有聊天都将被删除。这条消息从未保存，将从此聊天中移除。此操作无法撤销。");
  setLocale(null);
});
