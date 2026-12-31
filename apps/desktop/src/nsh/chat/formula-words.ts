// What a screen reader says for a formula. KaTeX is large, so this is loaded with the first one.
import { __parse, type KatexOptions } from "katex";
import renderA11yString from "katex/contrib/render-a11y-string";

declare module "katex" {
  /** Not in KaTeX's types. `renderA11yString` reads the same tree. */
  export function __parse(tex: string, options: KatexOptions): unknown;
}

// The model writes the formula, and anyone may have written what the model read. Within these a formula takes well under a millisecond.
const LONGEST = 160;
const MOST_STEPS = 200;
const options: KatexOptions = { maxExpand: 12, strict: false };

/** The work to put it into words. KaTeX goes through each superscript twice, so with every one inside another it doubles. */
function steps(node: unknown): number {
  if (!node || typeof node !== "object") return 0;
  let sum = 1;
  for (const [key, part] of Object.entries(node)) if (key !== "loc") sum += steps(part) * (key === "sup" ? 2 : 1);
  return sum;
}

/** In English words, or the TeX itself where that would take long or KaTeX has no words. */
export function wordsOf(tex: string): string {
  // A macro that repeats its argument (`#1`) grows without end while it is parsed: `maxExpand` counts the uses, not what they make.
  if (tex.length > LONGEST || tex.includes("#")) return tex;
  try {
    if (steps(__parse(tex, options)) > MOST_STEPS) return tex;
    const words = renderA11yString(tex, options);
    // Of `\not=` it makes a stroke that is not said, and "equals". It spells out each word within a formula.
    return /\u0338|start text/.test(words) ? tex : words;
  } catch {
    return tex;
  }
}
