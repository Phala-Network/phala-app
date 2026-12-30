// The chat's words in each language. They are added here and not put into the
// app's `locales/`, so a build without the chat does not carry them.
import { addTranslations, setLocale, t as translate } from "nsh/i18n";
import { labels } from "../ui/labels";
import { deviceChoice } from "./device-choice";
import type { ChatErrorKind } from "./engine/types";
import en from "./locales/en.json" with { type: "json" };
import zh from "./locales/zh.json" with { type: "json" };

export type TextKey = keyof typeof en;
/** `zh` also serves zh-CN, zh-TW and every other Chinese. */
const translations: Record<"en" | "zh", Record<TextKey, string>> = { en, zh };
addTranslations(translations);

/** The text in the language the app shows. Call it where the text is shown, so that it follows a change. */
export const t = (key: TextKey, values?: Readonly<Record<string, string | number>>): string => translate(key, values);

labels.close = () => t("common.close");
labels.done = () => t("common.done");
labels.dismiss = () => t("common.dismiss");

/** An error in the user's language. The service's own words are fixed English. */
export const errorText = (kind: ChatErrorKind): string => {
  const key = `error.${kind}`;
  return t(key in en ? key as TextKey : "error.service");
};

/** Each language by its own name, so that whoever picked a wrong one finds the way back. */
export const LANGUAGES = [{ value: "system" }, { value: "en", name: "English" }, { value: "zh", name: "简体中文" }] as const;

export const language = deviceChoice("chat.language", ["system", "en", "zh"], (value) =>
  setLocale(value === "system" ? null : value === "zh" ? "zh-CN" : "en"));
