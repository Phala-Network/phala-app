// Characters that show nothing, or turn the text around them, as what a model wrote may hold.

const HIDDEN = /(?![ \n])[\p{White_Space}\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

/** Their places, as UTF-16 offsets. A space and a line break can be seen. */
export const hiddenIn = (text: string): number[] =>
  Array.from(text.matchAll(HIDDEN), (match) => match.index);

/** What the text itself holds and could be taken for a mark, or for what stands for a break or a part left out. It is marked too, so that no two texts look the same. */
const MARK = /⇥|↵|⟨(?=U\+|…⟩)/;
const SHOWN = new RegExp(`${HIDDEN.source}|${MARK.source}`, "gu");

/** The text with a mark in place of each of them, which may take two units. */
export const marked = (text: string): string =>
  text.replace(SHOWN, (one) => one === "\t" ? "⇥" : `⟨U+${one.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`);

/** Where Unicode puts the scripts that are written from right to left. */
const FROM_RIGHT = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff\u{10800}-\u{10fff}\u{1e800}-\u{1efff}]/u;

/** A path as it is shown: marked, and each name in it set apart for its direction, as `<bdi>` does on a page, so that a name from right to left does not turn the order of the folders. */
export const shownPath = (path: string): string => {
  const text = marked(path);
  return FROM_RIGHT.test(text) ? text.replace(/[^/\\]+/g, "\u2068$&\u2069") : text;
};
