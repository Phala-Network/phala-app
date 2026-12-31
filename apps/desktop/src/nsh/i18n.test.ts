import { expect, test } from "nsh/test";
import { setLocale } from "nsh/i18n";
import { countText as counted } from "./count-text";
import { countText, serviceText, t, type TextKey } from "./i18n";
import { currency, formatCalendarDate, formatList, formatNearDay } from "../shared/lib/intl";
import en from "./locales/en.json" with { type: "json" };
import zh from "./locales/zh.json" with { type: "json" };

const holes = (text: string) => [...text.matchAll(/%\{(\w+)\}/g)].map(([, name]) => name).sort();

test("both languages have the same texts with the same values in them", () => {
  expect(Object.keys(zh)).toEqual(Object.keys(en));
  for (const key of Object.keys(en) as TextKey[]) expect([key, holes(zh[key])]).toEqual([key, holes(en[key])]);
});

test("texts, counts, dates and the service's fixed sentences follow the language", () => {
  const texts = () => [t("page.usage"), countText("usage.kept", 1), countText("usage.kept", 2048), formatCalendarDate(Date.UTC(2026, 11, 30)), serviceText("Start Protection"), formatNearDay(Date.now()), formatList(["a", "b"])];
  setLocale("en");
  expect(texts()).toEqual(["Usage", "1 record · kept on this device", "2,048 records · kept on this device", "Dec 30, 2026", "Start Protection", "today", "a and b"]);
  setLocale("zh-CN");
  expect(texts()).toEqual(["用量", "1 条记录 · 保存在此设备上", "2,048 条记录 · 保存在此设备上", "2026年12月30日", "开启保护", "今天", "a和b"]);
  expect([serviceText("Cannot listen on 127.0.0.1"), currency(0.4)]).toEqual(["Cannot listen on 127.0.0.1", "US$0.40"]);
  setLocale(null);
});

test("a language without the form a count asks for shows its general text", () => {
  const texts: Record<string, string> = { "files.other": "%{count} files" };
  const translate = (key: string, values: Readonly<Record<string, string | number>>) => texts[key]?.replace("%{count}", String(values.count)) ?? `en.${key}`;
  expect(counted(translate, "files", 1)).toBe("1 files");
  texts["files.one"] = "One file";
  expect([counted(translate, "files", 1), counted(translate, "files", 1200)]).toEqual(["One file", "1,200 files"]);
});
