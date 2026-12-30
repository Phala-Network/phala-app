// What is said of a reply: the words a reader sees, cut by language.
import { type TextViewBlock, type TextViewInline, TextView } from "nsh/base";
import { displayMath } from "./engine/markdown";
import type { Source } from "./engine/types";
import { t } from "./i18n";
import type { Utterance } from "./read-aloud";

/** Of Latin and the scripts written with spaces the words count, of the others the characters. */
const SCRIPTS: readonly (readonly [language: string, script: RegExp])[] = [
  ["en", /\p{Script=Latin}+/gu], ["zh", /\p{Script=Han}/gu], ["ko", /\p{Script=Hangul}+/gu], ["ru", /\p{Script=Cyrillic}+/gu], ["ar", /\p{Script=Arabic}+/gu],
  ["he", /\p{Script=Hebrew}+/gu], ["el", /\p{Script=Greek}+/gu], ["hi", /\p{Script=Devanagari}+/gu], ["th", /\p{Script=Thai}/gu],
];
const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/gu;

/** The language of a text, by its script. Latin letters count as English, which is all they tell. */
function languageOf(text: string): string {
  let most = 0;
  let found = "en";
  for (const [language, script] of SCRIPTS) {
    const count = text.match(script)?.length ?? 0;
    if (count > most) [most, found] = [count, language];
  }
  // A Chinese text may quote a Japanese word.
  return found === "zh" && (text.match(KANA)?.length ?? 0) > most / 5 ? "ja" : found;
}

/** The language of most of a reply. Code is not read. */
export const mainLanguage = (markdown: string) => languageOf(markdown.replace(/^ *(`{3,}|~{3,})[^]*?(?:^ *\1|$(?![^]))/gm, ""));

/** Stands where something was that is not read, as Unicode has it. */
const LEFT_OUT = "\ufffc";
const FOREIGN = /((?:[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Cyrillic}\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Devanagari}\p{Script=Thai}]+[\s\p{P}]*)+)/u;
/** What some engines take at once is limited, and a pause between utterances is heard. */
const LONGEST = 300;

const wordsOf = (content: readonly TextViewInline[] = []): string => content.map((part) => {
  switch (part.type) {
    case "text": case "keyboard": return part.text;
    case "code": return part.code;
    case "math": return /^[\p{L}\d\s.,%]+$/u.test(part.tex) ? part.tex : LEFT_OUT;
    case "image": return part.alt ?? "";
    case "break": return "\n";
    case "footnoteReference": return "";
    default: return wordsOf(part.content);
  }
}).join("");

/** The words of each block, or what is said in its place. */
const passagesOf = (blocks: readonly TextViewBlock[] = []): (string | { note: string })[] => blocks.flatMap((block) => {
  switch (block.type) {
    case "paragraph": case "heading": return [wordsOf(block.content)];
    case "blockquote": case "custom": return passagesOf(block.children);
    case "list": return block.items.flatMap(({ children }, index) => {
      const [first = "", ...rest] = passagesOf(children);
      return [block.ordered && typeof first === "string" ? `${(block.start ?? 1) + index}, ${first}` : first, ...rest];
    });
    case "details": return [wordsOf(block.summary), ...passagesOf(block.children)];
    case "codeBlock": return [{ note: t("aloud.code") }];
    case "table": return [{ note: t("aloud.table") }];
    case "math": return [{ note: t("aloud.formula") }];
    case "rule": return [];
  }
});

/** `voices`: the languages that can be said. `ours`: that of the app. */
export function utterancesOf(markdown: string, sources: readonly Source[], voices: ReadonlySet<string>, ours: string): Utterance[] {
  const main = mainLanguage(markdown);
  const cited = new Set(sources.map(({ n }) => n));
  const spoken = (language: string) => voices.has(language) ? language : main;
  const said: Utterance[] = [];
  const note = (text: string) => { if (voices.has(ours)) said.push({ text, language: ours }); };
  const say = (text: string, language: string) => {
    if (!/[\p{L}\p{N}]/u.test(text)) return;
    said.push({ text: text.trim(), language });
  };
  const { blocks } = TextView.parse(displayMath(markdown));
  for (const passage of passagesOf(blocks)) {
    if (typeof passage !== "string") {
      note(passage.note);
      continue;
    }
    passage.split(LEFT_OUT).forEach((text, index) => {
      if (index) note(t("aloud.formula"));
      let together = "";
      let language = "";
      const add = (piece: string, its: string) => {
        if (its !== language || together.length + piece.length > LONGEST) {
          say(together, language);
          together = "";
        }
        language = its;
        together += piece;
      };
      const words = text
        // The number of a source, and an address but for its site.
        .replace(/\s?\[(\d{1,3})\]/g, (mark, n) => cited.has(Number(n)) ? "" : mark)
        .replace(/https?:\/\/(?:www\.)?([\w.-]*\w)(?:[/?#:](?:[!-~]*[\w/])?)?/g, "$1");
      for (const sentence of words.split(/(?<=[。！？\n])|(?<=[.!?]\s)/u)) {
        const its = languageOf(sentence);
        // Voices for other scripts say Latin words as well, but not the other way round.
        for (const piece of its === "en" ? sentence.split(FOREIGN) : [sentence]) {
          const found = languageOf(piece);
          add(piece, spoken(main === "ja" && found === "zh" ? "ja" : its === "en" ? found : its));
        }
      }
      say(together, language);
    });
  }
  return said;
}
