// The words of the proxy pages in each language. The chat has its own, so that
// phones do not carry these.
import { locale } from "nsh";
import { addTranslations, t as translate } from "nsh/i18n";
import { SERVICE_TEXTS, type TextCode } from "../shared/contracts";
import { AuthoredError, ServiceError } from "../shared/lib/error-message";
import { followLanguage, formatCount } from "../shared/lib/format";
import english from "./locales/en.json" with { type: "json" };
import zh from "./locales/zh.json" with { type: "json" };

/** The background service's texts have their English in its own list; only their translations are here. */
const serviceTexts = Object.fromEntries(Object.entries(SERVICE_TEXTS).map(([code, text]) => [`service.${code}`, text])) as Record<`service.${keyof typeof SERVICE_TEXTS}`, string>;
export const en = { ...english, ...serviceTexts };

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

/** A text of the background service: translated by its code, or its English where this app does not know the code. */
export function serviceText(text: string, code: TextCode | undefined): string {
  const key = `service.${code?.code}`;
  return isKey(key) ? t(key, code?.values) : text;
}

/** Why something failed, as the background service says it. English of its own stands under a translated introduction. */
export function serviceReason(text: string, code: TextCode | undefined): string {
  return code && isKey(`service.${code.code}`) ? serviceText(text, code) : t("error.fromService", { text });
}

/** What a failed call says; only a message written for the user is shown. */
export function errorText(error: unknown): string {
  if (!(error instanceof AuthoredError) || !error.message) return t("error.unexplained");
  return error instanceof ServiceError ? serviceReason(error.message, error.code) : error.message;
}
