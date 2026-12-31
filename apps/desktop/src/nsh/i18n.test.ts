import { expect, test } from "nsh/test";
import { setLocale } from "nsh/i18n";
import { countText as counted } from "./count-text";
import { countText, en, errorText, serviceReason, serviceText, t, type TextKey } from "./i18n";
import { AuthoredError, ServiceError } from "../shared/lib/error-message";
import { currency, formatCalendarDate, formatList, formatNearDay } from "../shared/lib/intl";
import zh from "./locales/zh.json" with { type: "json" };

const holes = (text: string) => [...text.matchAll(/%\{(\w+)\}/g)].map(([, name]) => name).sort();

test("each language has every text, the service's codes included, with the same values in it", () => {
  expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort());
  for (const key of Object.keys(en) as TextKey[]) expect([key, holes(zh[key])]).toEqual([key, holes(en[key])]);
});

test("texts, counts and dates follow the language", () => {
  const texts = () => [t("page.usage"), countText("usage.kept", 1), countText("usage.kept", 2048), formatCalendarDate(Date.UTC(2026, 11, 30)), formatNearDay(Date.now()), formatList(["a", "b"])];
  setLocale("en");
  expect(texts()).toEqual(["Usage", "1 record · kept on this device", "2,048 records · kept on this device", "Dec 30, 2026", "today", "a and b"]);
  setLocale("zh-CN");
  expect([...texts(), currency(0.4)]).toEqual(["用量", "1 条记录 · 保存在此设备上", "2,048 条记录 · 保存在此设备上", "2026年12月30日", "今天", "a和b", "US$0.40"]);
  setLocale(null);
});

test("the service's texts are translated by their code and stay English without one this app knows", () => {
  const port = { code: "portInUse", values: { port: "4180", address: "127.0.0.1" } };
  setLocale("zh-CN");
  expect(serviceText("Reworded: 4180 is taken", port)).toBe("127.0.0.1 上的端口 4180 已被占用");
  // An older service sends no code, a newer one may send one of its own.
  for (const code of [undefined, { code: "notYetKnown" }, { code: "toString" }]) {
    expect([serviceText("Disk full", code), serviceReason("Disk full", code)]).toEqual(["Disk full", "后台服务的说明：Disk full"]);
  }
  expect(errorText(new ServiceError("English", port))).toBe("127.0.0.1 上的端口 4180 已被占用");
  setLocale("en");
  expect(errorText(new ServiceError("Disk full"))).toBe("Disk full");
  setLocale(null);
});

test("only a message written for the user is shown", () => {
  setLocale("en");
  expect(errorText(new AuthoredError("Settings are read-only."))).toBe("Settings are read-only.");
  for (const error of [new TypeError("Failed to fetch"), "No browser is configured.", new AuthoredError(""), undefined]) {
    expect(errorText(error)).toBe(t("error.unexplained"));
  }
  setLocale(null);
});

test("a language without the form a count asks for shows its general text", () => {
  const texts: Record<string, string> = { "files.other": "%{count} files" };
  const translate = (key: string, values: Readonly<Record<string, string | number>>) => texts[key]?.replace("%{count}", String(values.count)) ?? `en.${key}`;
  expect(counted(translate, "files", 1)).toBe("1 files");
  texts["files.one"] = "One file";
  expect([counted(translate, "files", 1), counted(translate, "files", 1200)]).toEqual(["One file", "1,200 files"]);
});
