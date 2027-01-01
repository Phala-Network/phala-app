// The colors of code. Where nothing is set here, NSH finds and paints them itself.
import { cleanup, colorScheme, effect, signal } from "nsh";
import type { TextViewDocument, TextViewInline } from "nsh/base";
import theme from "../theme.json";
import { coloredAs, languageOf } from "./code-language";

/** In the order of `Kind` in chat-colors/src/lib.rs, light and dark: the colors of NSH's own code blocks, but for comments, which the theme sets for both. */
const KINDS: readonly (readonly [light: string, dark: string] | "strong" | "emphasis")[] = [
  [theme.cssVars.light["syntax-comment"], theme.cssVars.dark["syntax-comment"]], // Comment
  ["#8250df", "#c4a7ff"], // Keyword
  ["#116329", "#9fd68a"], // String
  ["#953800", "#f5b27a"], // Number
  ["#0550ae", "#82b8ff"], // Title
  ["#7d4e00", "#f0c674"], // Attribute
  ["#0a7285", "#6fd3d8"], // Type
  ["#cf222e", "#f87171"], // Deletion
  "strong",
  "emphasis",
  ["#8250df", "#c4a7ff"], // Operator
];
const COMMENT = 0;

/** Three numbers for each piece that has a kind: from, to, kind. In order and apart from each other. */
export type Pieces = Uint32Array;

export interface CodeColors {
  /** What was found before, so that code which comes into view again has its colors at once. */
  known(language: string, code: string): Pieces | undefined;
  /** Undefined if they cannot be had. */
  find(language: string, code: string): Promise<Pieces | undefined>;
}

let source: CodeColors | undefined;
export const setCodeColors = (colors: CodeColors) => { source = colors; };

/** Gets the rules of a language ahead, which take the longest, with the first line of some code whose end is yet to come. False until that line is there. */
export function warmColors(language: string, code: string): boolean {
  const text = code.trimStart();
  const end = text.indexOf("\n");
  if (end < 0) return false;
  const name = languageOf(language);
  if (name) void source?.find(name, text.slice(0, end));
  return true;
}

/** A block with `code()`, in color while there is a `language()`. */
export function colorCode(code: () => string, language: () => string | undefined): { colored: () => boolean; document: () => TextViewDocument } {
  const colors = source;
  if (!colors) {
    return { colored: () => language() !== undefined, document: () => ({ blocks: [{ type: "codeBlock", code: code(), language: coloredAs(language(), code()) }] }) };
  }
  const found = signal<{ code: string; pieces: Pieces } | undefined>(undefined);
  effect(() => {
    const [name, text] = [languageOf(language()), code()];
    const known = name && colors.known(name, text);
    found.set(known ? { code: text, pieces: known } : undefined);
    if (!name || known) return;
    let gone = false;
    cleanup(() => { gone = true; });
    void colors.find(name, text).then((pieces) => { if (!gone && pieces) found.set({ code: text, pieces }); });
  });
  return {
    colored: () => Boolean(found()),
    document() {
      const now = found(), text = code();
      return { blocks: [{ type: "codeBlock", code: text, content: now?.code === text ? paint(text, now.pieces, colorScheme() === "dark") : undefined }] };
    },
  };
}

/** `code` as what NSH shows in its place. */
function paint(code: string, pieces: Pieces, dark: boolean): TextViewInline[] {
  const painted: TextViewInline[] = [];
  let at = 0;
  const plain = (to: number) => {
    if (to > at) painted.push({ type: "text", text: code.slice(at, to) });
  };
  for (let index = 0; index < pieces.length; index += 3) {
    const [from = 0, to = 0, number = 0] = pieces.subarray(index, index + 3);
    const kind = KINDS[number];
    if (!kind) continue;
    plain(from);
    const content: TextViewInline[] = [{ type: "text", text: code.slice(from, to) }];
    painted.push(typeof kind === "string" ? { type: kind, content }
      : { type: "textStyle", color: kind[dark ? 1 : 0], content: number === COMMENT ? [{ type: "emphasis", content }] : content });
    at = to;
  }
  plain(code.length);
  return painted;
}
