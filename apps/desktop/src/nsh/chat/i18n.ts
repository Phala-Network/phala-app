// The chat's words in each language. They are added here and not put into the
// app's `locales/`, so a build without the chat does not carry them.
import { addTranslations, t as translate } from "nsh/i18n";
import type { ChatErrorKind } from "./engine/types";
import en from "./locales/en.json" with { type: "json" };
import zh from "./locales/zh.json" with { type: "json" };

export type TextKey = keyof typeof en;
/** `zh` also serves zh-CN, zh-TW and every other Chinese. */
const translations: Record<"en" | "zh", Record<TextKey, string>> = { en, zh };
addTranslations(translations);

/** The text in the language the app shows. Call it where the text is shown, so that it follows a change. */
export const t = (key: TextKey, values?: Readonly<Record<string, string | number>>): string => translate(key, values);

/** An error in the user's language. The service's own words are fixed English. */
export const errorText = (kind: ChatErrorKind): string => {
  const key = `error.${kind}`;
  return t(key in en ? key as TextKey : "error.service");
};
