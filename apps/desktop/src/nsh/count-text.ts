// Texts with a count in them, for the words of the proxy pages and the chat alike.
import { locale } from "nsh";
import { followLanguage, formatCount, pluralForm } from "../shared/lib/intl";

followLanguage(locale);

type Values = Readonly<Record<string, string | number>>;

/**
 * The text `key.one`, `key.few`, `key.many` or `key.other`, whichever goes with
 * the count in the shown language, and `key.other` where the language has no such text.
 */
export function countText(translate: (key: string, values: Values) => string, key: string, count: number, values?: Values): string {
  const all = { ...values, count: formatCount(count) };
  const form = `${key}.${pluralForm(count)}`;
  const text = translate(form, all);
  // What `t` of nsh/i18n answers for a key without a text ends with that key.
  return text.endsWith(form) ? translate(`${key}.other`, all) : text;
}
