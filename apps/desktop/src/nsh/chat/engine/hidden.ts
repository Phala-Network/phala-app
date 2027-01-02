// Characters that show nothing, or turn the text around them, as what a model wrote may hold.

/** Their places, as UTF-16 offsets. A space and a line break can be seen. */
export const hiddenIn = (text: string): number[] =>
  Array.from(text.matchAll(/(?![ \n])[\p{White_Space}\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu), (match) => match.index);

/** The text with a mark in place of each of them, which may take two units. */
export function marked(text: string, hidden: readonly number[] = hiddenIn(text)): string {
  let from = 0;
  let shown = "";
  for (const at of hidden) {
    const code = text.codePointAt(at)!;
    shown += text.slice(from, at) + (code === 9 ? "⇥" : `⟨U+${code.toString(16).toUpperCase().padStart(4, "0")}⟩`);
    from = at + (code > 0xffff ? 2 : 1);
  }
  return shown + text.slice(from);
}
