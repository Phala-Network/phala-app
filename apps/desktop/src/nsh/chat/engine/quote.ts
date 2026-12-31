// A quoted passage is part of the text a user sends, marked as in mail and
// Markdown, so that every model and every version of the app reads it.

/** A single line of a list goes without its bullet, which the view puts before the text that is marked. */
export const quoted = (text: string) => text.trim().replace(/^[•◦▪]\s+(.*)$/, "$1").split(/\r?\n/).map((line) => line.trim() ? `> ${line}` : ">").join("\n");

/** Puts a quote at the end of what is written, with room for the words about it. */
export const withQuote = (text: string, passage: string) => `${text.trim() ? `${text.trimEnd()}\n\n` : ""}${quoted(passage)}\n\n`;

interface Passage {
  quote: boolean;
  text: string;
}

/** The quotes of a text and what stands between them, in order. */
export function passagesOf(text: string): Passage[] {
  const passages: { quote: boolean; lines: string[] }[] = [];
  for (const line of text.split("\n")) {
    const quote = /^>( |$)/.test(line);
    const last = passages.at(-1);
    if (last?.quote === quote) last.lines.push(quote ? line.slice(2) : line);
    else passages.push({ quote, lines: [quote ? line.slice(2) : line] });
  }
  return passages.map(({ quote, lines }) => ({ quote, text: lines.join("\n").replace(/^\n+|\s+$/g, "") })).filter((passage) => passage.text);
}
