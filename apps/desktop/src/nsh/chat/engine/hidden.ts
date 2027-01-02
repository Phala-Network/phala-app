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
