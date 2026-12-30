// The language of the whole app: the system's, or the one the user picked.
import { setLocale } from "nsh/i18n";
import { deviceChoice } from "./device-choice";

export const language = deviceChoice("language", ["system", "en", "zh"], (value) =>
  setLocale(value === "system" ? null : value === "zh" ? "zh-CN" : "en"));

/** Each language by its own name, so that whoever picked a wrong one finds the way back. */
export const languageOptions = (system: string) => [{ value: "system", label: system }, { value: "en", label: "English" }, { value: "zh", label: "简体中文" }];
