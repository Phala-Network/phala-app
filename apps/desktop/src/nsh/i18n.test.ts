import { expect, test } from "nsh/test";
import { setLocale } from "nsh/i18n";
import { countText, serviceText, t, type TextKey } from "./i18n";
import { currency, formatCalendarDate } from "../shared/lib/format";
import en from "./locales/en.json" with { type: "json" };
import zh from "./locales/zh.json" with { type: "json" };

const holes = (text: string) => [...text.matchAll(/%\{(\w+)\}/g)].map(([, name]) => name).sort();

test("both languages have the same texts with the same values in them", () => {
  expect(Object.keys(zh)).toEqual(Object.keys(en));
  for (const key of Object.keys(en) as TextKey[]) expect([key, holes(zh[key])]).toEqual([key, holes(en[key])]);
});

test("texts, counts, dates and the service's fixed sentences follow the language", () => {
  const texts = () => [t("page.usage"), countText("usage.kept", 1), countText("usage.kept", 2048), formatCalendarDate(Date.UTC(2026, 11, 30)), serviceText("Start Protection")];
  setLocale("en");
  expect(texts()).toEqual(["Usage", "1 record · kept on this device", "2,048 records · kept on this device", "Dec 30, 2026", "Start Protection"]);
  setLocale("zh-CN");
  expect(texts()).toEqual(["用量", "1 条记录 · 保存在此设备上", "2,048 条记录 · 保存在此设备上", "2026年12月30日", "开启保护"]);
  expect([serviceText("Cannot listen on 127.0.0.1"), currency(0.4)]).toEqual(["Cannot listen on 127.0.0.1", "US$0.40"]);
  setLocale(null);
});
