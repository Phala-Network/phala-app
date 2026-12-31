import assert from "node:assert/strict";
import { test } from "node:test";
import { formatUsageValue, protectedShare } from "../src/shared/lib/format.ts";
import { currency, followLanguage, formatCalendarDate, formatCompact, formatCompactMoney, formatCost, formatList, formatMoney, formatNearDay, pluralForm } from "../src/shared/lib/intl.ts";

let language = "en";
followLanguage(() => language);

test("a compact figure keeps small fractions, as on the cost axis", () => {
  assert.equal(formatCompact(0.02), "0.02");
  assert.equal(formatCompact(0.25), "0.25");
  assert.equal(formatCompact(1500), "1.5K");
  assert.deepEqual([0, 0.02, 950, 1500].map(formatCompactMoney), ["$0", "$0.02", "$950", "$1.5K"]);
});

test("a cost is exact to six decimals and shows at least two, as the CLI writes it", () => {
  assert.equal(currency(0), "$0.00");
  assert.equal(currency(0.4), "$0.40");
  assert.equal(currency(0.0125), "$0.0125");
  assert.equal(currency(0.000035), "$0.000035");
  assert.equal(currency(0.0000004), "$0.00");
  assert.equal(currency(12.5), "$12.50");
  assert.equal(currency(5e-7), "$0.000001");
  assert.equal(currency(1234.5), "$1,234.50");
  assert.equal(currency(-1.5), "-$1.50");
});

test("a balance or total shows cents from $1, and four significant digits below it", () => {
  assert.equal(formatMoney(14022.579542), "$14,022.58");
  assert.equal(formatMoney(1.23456), "$1.23");
  assert.equal(formatMoney(0.2146123), "$0.2146");
  assert.equal(formatMoney(0.000123), "$0.000123");
  assert.equal(formatMoney(0.0125), "$0.0125");
  assert.equal(formatMoney(0.999), "$0.999");
  assert.equal(formatMoney(0.99996), "$1.00");
  assert.equal(formatMoney(0.5), "$0.50");
  assert.equal(formatMoney(0.05), "$0.05");
  assert.equal(formatMoney(0), "$0.00");
  assert.equal(formatMoney(-0.2146123), "-$0.2146");
  assert.equal(formatMoney(-1234.5), "-$1,234.50");
});

test("a request's cost in a column has four decimals, however small", () => {
  assert.deepEqual([0, 0.000035, 0.0001, 0.0125, 0.29, 1.23456].map(formatCost), ["$0.0000", "<$0.0001", "$0.0001", "$0.0125", "$0.2900", "$1.2346"]);
});

test("the usage chart writes a cost as the Cost card does, and a count in full", () => {
  assert.equal(formatUsageValue("cost", 0.2146123), "$0.2146");
  assert.equal(formatUsageValue("cost", 14022.579542), "$14,022.58");
  assert.equal(formatUsageValue("tokens", 1234567), "1,234,567");
  assert.equal(formatUsageValue("requests", 12), "12");
});

test("a deprecation date is the UTC calendar date, whatever the local time zone", () => {
  assert.equal(formatCalendarDate(Date.UTC(2026, 10, 20)), "Nov 20, 2026");
});

test("100% protected means every response, however many there are", () => {
  assert.equal(protectedShare(1202, 1202), "100%");
  assert.equal(protectedShare(1198, 1202), "99.6%");
  assert.equal(protectedShare(999_999, 1_000_000), "99.9%");
  assert.equal(protectedShare(0, 3), "0%");
});

test("near days, lists and counts follow the shown language", (context) => {
  context.after(() => { language = "en"; });
  const now = new Date(2026, 10, 18, 23, 30).getTime();
  const written = () => [-1, 0, 1, 6, 7].map((days) => formatNearDay(new Date(2026, 10, 18 + days, 0, 15).getTime(), now)).concat(formatList(["a", "b", "c"]));
  assert.deepEqual(written(), ["yesterday", "today", "tomorrow", "Tuesday", "Nov 25", "a, b, and c"]);
  assert.deepEqual([1, 2].map(pluralForm), ["one", "other"]);
  language = "zh-CN";
  assert.deepEqual(written(), ["昨天", "今天", "明天", "星期二", "11月25日", "a、b和c"]);
  language = "pl";
  assert.deepEqual([1, 2, 5, 1.5].map(pluralForm), ["one", "few", "many", "other"]);
});
