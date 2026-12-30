// The words of the proxy pages in each language. The chat has its own, so that
// phones do not carry these.
import { locale } from "nsh";
import { addTranslations, t as translate } from "nsh/i18n";
import { errorMessage } from "../shared/lib/error-message";
import { followLanguage, formatCount } from "../shared/lib/format";
import en from "./locales/en.json" with { type: "json" };
import zh from "./locales/zh.json" with { type: "json" };

export type TextKey = keyof typeof en;
type Values = Readonly<Record<string, string | number>>;

/** Keeps these keys apart from the chat's. */
const PREFIX = "app.";
const prefixed = (texts: Record<TextKey, string>) => Object.fromEntries(Object.entries(texts).map(([key, text]) => [PREFIX + key, text]));
/** `zh` also serves zh-CN, zh-TW and every other Chinese. */
addTranslations({ en: prefixed(en), zh: prefixed(zh) });
followLanguage(locale);

/** The text in the language the app shows. Call it where the text is shown, so that it follows a change. */
export const t = (key: TextKey, values?: Values): string => translate(PREFIX + key, values);

export const isKey = (key: string): key is TextKey => Object.hasOwn(en, key);

type CountKey = TextKey extends infer Key ? Key extends `${infer Name}.other` ? Name : never : never;

/** A text with a count in it: "1 record", "2,048 records". */
export const countText = (key: CountKey, count: number, values?: Values): string =>
  t(`${key}.${count === 1 ? "one" : "other"}` as TextKey, { ...values, count: formatCount(count) });

/** Fixed sentences of the background service, which writes English. One without a translation stays as it is. */
export function serviceText(text: string): string {
  const key = `service.${text}`;
  return isKey(key) ? t(key) : text;
}

export const errorText = (error: unknown): string => serviceText(errorMessage(error));
