// A made-up language for tests: every text of the locale files with accents, in
// brackets and longer, so that a text written into the code and a layout too
// narrow for other languages show. en-XA is the usual tag for it.
import { addTranslations, setLocale } from "nsh/i18n";
import chat from "../../chat/locales/en.json" with { type: "json" };
import app from "../../locales/en.json" with { type: "json" };

const ACCENTS: Record<string, string> = { a: "á", c: "ç", d: "ð", e: "é", g: "ĝ", i: "í", k: "ķ", l: "ļ", n: "ñ", o: "ö", r: "ŕ", s: "š", t: "ţ", u: "ü", w: "ŵ", y: "ý", A: "Å", C: "Ç", D: "Ð", E: "É", I: "Î", N: "Ñ", O: "Ö", R: "Ŕ", S: "Š", T: "Ţ", U: "Û", W: "Ŵ", Y: "Ý" };
/** The places for values stay as they are. */
const accented = (text: string) => text.replace(/%\{\w+\}|[A-Za-z]/g, (part) => ACCENTS[part] ?? part);
const longer = (text: string) => " ééééé".repeat(Math.ceil(text.length * 0.35 / 6));
const pseudo = (prefix: string, texts: Record<string, string>) =>
  Object.fromEntries(Object.entries(texts).map(([key, text]) => [prefix + key, key === "language.tag" ? "en-XA" : `[${accented(text)}${longer(text)}]`]));

export function showPseudo(): void {
  addTranslations({ "en-XA": { ...pseudo("app.", app), ...pseudo("", chat) } });
  setLocale("en-XA");
}
