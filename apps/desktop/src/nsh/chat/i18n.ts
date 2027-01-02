// The chat's words in each language. They are added here and not put into the
// app's `locales/`, so a build without the chat does not carry them.
import { addTranslations, t as translate } from "nsh/i18n";
import { formatCount } from "../../shared/lib/intl";
import { countText as countedText } from "../count-text";
import type { ChatErrorKind } from "./engine/types";
import en from "./locales/en.json" with { type: "json" };
import zh from "./locales/zh.json" with { type: "json" };

export type TextKey = keyof typeof en;
/** `zh` also serves zh-CN, zh-TW and every other Chinese. */
const translations: Record<"en" | "zh", Record<TextKey, string>> = { en, zh };
addTranslations(translations);

type Values = Readonly<Record<string, string | number>>;
const written = (values: Values) => Object.fromEntries(Object.entries(values).map(([name, value]) => [name, typeof value === "number" ? formatCount(value) : value]));

/** The text in the language the app shows, with its numbers as that language writes them. Call it where the text is shown, so that it follows a change. */
export const t = (key: TextKey, values?: Values): string =>
  translate(key, values && written(values));

export type CountKey = TextKey extends infer Key ? Key extends `${infer Name}.other` ? Name : never : never;

/** A text whose words change with the count in it: "1 chat", "2,048 chats". */
export const countText = (key: CountKey, count: number, values?: Values): string => countedText(translate, key, count, values && written(values));

/** Whole sentences after one another, without those there are none of. Chinese has no space between them. */
export const sentences = (...texts: readonly (string | false | undefined)[]): string =>
  texts.filter(Boolean).join(t("language.tag").startsWith("zh") ? "" : " ");

/** An error in the user's language. The service's own words are fixed English. */
export const errorText = (kind: ChatErrorKind): string => {
  const key = `error.${kind}`;
  return t(key in en ? key as TextKey : "error.service");
};
