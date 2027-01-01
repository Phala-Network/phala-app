// Dates, figures, money and counts as the shown language writes them, for the
// proxy pages and the chat alike. A screen makes no format of its own.
let shownLanguage = (): string | undefined => undefined;

/** Names the language the app shows; until then the formats follow the system. */
export function followLanguage(language: () => string): void {
  shownLanguage = language;
}

/** A formatter made once for each language the app shows. */
export function inLanguage<Format>(make: (language: string | undefined) => Format): () => Format {
  let made: { language: string | undefined; format: Format } | undefined;
  return () => {
    const language = shownLanguage();
    if (made?.language !== language || !made) made = { language, format: make(language) };
    return made.format;
  };
}

// One formatter of each kind for the dates, times and abbreviated figures the
// window shows, so a list, a table and a chart agree.
const dayFormat = inLanguage((language) => new Intl.DateTimeFormat(language, { month: "short", day: "numeric", year: "numeric" }));
const utcDateFormat = inLanguage((language) => new Intl.DateTimeFormat(language, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" }));
const timeFormat = inLanguage((language) => new Intl.DateTimeFormat(language, { hour: "numeric", minute: "2-digit" }));
const dateTimeFormat = inLanguage((language) => new Intl.DateTimeFormat(language, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }));
const momentFormat = inLanguage((language) => new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "medium" }));
const weekdayFormat = inLanguage((language) => new Intl.DateTimeFormat(language, { weekday: "long" }));
const shortDayFormat = inLanguage((language) => new Intl.DateTimeFormat(language, { month: "short", day: "numeric" }));
const daysFormat = inLanguage((language) => new Intl.RelativeTimeFormat(language, { numeric: "auto" }));
const listFormat = inLanguage((language) => new Intl.ListFormat(language, { type: "conjunction" }));
// The native app's engine has no Intl.PluralRules (NSH 0.12); one and other are all that English and Chinese need.
const pluralRules = inLanguage((language) => typeof Intl.PluralRules === "function" ? new Intl.PluralRules(language) : undefined);
const compactFormat = inLanguage((language) => new Intl.NumberFormat(language, { notation: "compact" }));
// The short "$" also where a language writes "US$", as an axis has little room.
const compactMoneyFormat = inLanguage((language) => new Intl.NumberFormat(language, { style: "currency", currency: "USD", currencyDisplay: "narrowSymbol", notation: "compact" }));
const countFormat = inLanguage((language) => new Intl.NumberFormat(language));
const currencyFormat = inLanguage((language) => new Intl.NumberFormat(language, { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 6 }));
const dollarsFormat = inLanguage((language) => new Intl.NumberFormat(language, { style: "currency", currency: "USD", maximumFractionDigits: 0 }));
const centsFormat = inLanguage((language) => new Intl.NumberFormat(language, { style: "currency", currency: "USD" }));
const costFormat = inLanguage((language) => new Intl.NumberFormat(language, { style: "currency", currency: "USD", minimumFractionDigits: 4, maximumFractionDigits: 4 }));
const significantFormat = inLanguage((language) => new Intl.NumberFormat(language, { style: "currency", currency: "USD", maximumSignificantDigits: 4 }));

/** A time of day, or with `date` the day and time, of a millisecond timestamp. */
export function formatTimestamp(value: number, date = false): string {
  return (date ? dateTimeFormat : timeFormat)().format(value);
}

/** With the seconds, to tell two things of one minute apart. */
export const formatMoment = (value: number): string => momentFormat().format(value);

/** The local date of a millisecond timestamp, including the year. */
export function formatDay(value: number): string {
  return dayFormat().format(value);
}

/** The calendar date a UTC-midnight millisecond timestamp names, such as a model's deprecation date, in any time zone. */
export function formatCalendarDate(value: number): string {
  return utcDateFormat().format(value);
}

/** A figure abbreviated for a summary or an axis, to two significant digits: 0.02, 950, 9K, 1.5M. */
export function formatCompact(value: number): string {
  return compactFormat().format(value);
}

/** A figure in full: 1,234,567. */
export function formatCount(value: number): string {
  return countFormat().format(value);
}

/** A US dollar amount as short as `formatCompact`, for an axis: $0.02, $950, $1.5K. */
export function formatCompactMoney(value: number): string {
  return compactMoneyFormat().format(value);
}

/** A price or one request's cost, exact to six decimals and at least two: $0.40, $0.000035. The CLI's `usd` writes the same figures. */
export function currency(value: number): string {
  return currencyFormat().format(value);
}

/** The same without the cents of whole dollars, for a line with several prices: $2, $0.30. */
export function shortCurrency(value: number): string {
  return Number.isInteger(value) ? dollarsFormat().format(value) : currency(value);
}

/**
 * A US dollar amount for a balance or a total, short enough for a button or a
 * card: cents from $1 up ($14,022.58), and below $1 up to four significant
 * digits but never fewer than two decimals ($0.2146, $0.000123, $0.50). The
 * CLI's `usd_amount` writes the same figures.
 */
export function formatMoney(value: number): string {
  // Four significant digits only where cents would lose a sub-dollar amount.
  const fraction = significantFormat().formatToParts(value).find((part) => part.type === "fraction")?.value ?? "";
  return Math.abs(value) < 1 && fraction.length > 2 ? significantFormat().format(value) : centsFormat().format(value);
}

/** One request's cost in a column: always four decimals, so that the points stand below each other. The record's details have it exactly. */
export function formatCost(value: number): string {
  return value > 0 && value < 0.0001 ? `<${costFormat().format(0.0001)}` : costFormat().format(value);
}

/** A day close to now, for the middle of a sentence: yesterday, today, tomorrow, Friday; further away Nov 20. */
export function formatNearDay(value: number, now = Date.now()): string {
  const days = Math.round((new Date(value).setHours(0, 0, 0, 0) - new Date(now).setHours(0, 0, 0, 0)) / 86_400_000);
  if (Math.abs(days) <= 1) return daysFormat().format(days, "day");
  return (days > 0 && days < 7 ? weekdayFormat : shortDayFormat)().format(value);
}

/** Several things in one sentence: a, b, and c. */
export function formatList(items: readonly string[]): string {
  return listFormat().format(items);
}

/** The form of a text that goes with a count in the shown language: "one", "few", "many", "other". */
export function pluralForm(count: number): Intl.LDMLPluralRule {
  return pluralRules()?.select(count) ?? (count === 1 ? "one" : "other");
}
