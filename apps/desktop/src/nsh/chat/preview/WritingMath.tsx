// NSH's Markdown reader knows which expressions are formulas. Its editor has no Markdown
// syntax for custom atoms, so give them temporary names only while crossing that boundary.
import { defineExtension, type RichNodeJSON, type RichNodeViewProps, type TextViewBlock, type TextViewInline, type TextViewMath } from "nsh/base";
import { Formula } from "../Formula";

function Equation(props: RichNodeViewProps) {
  return <Each of={[props.node.attrs.tex]}>{(tex) =>
    <Formula formula={{ tex: tex(), display: props.node.type === "blockMath" }} inWords width="100%" />
  }</Each>;
}

export const equations = ["inlineMath", "blockMath"].map((name) => defineExtension({
  name,
  // A leaf occupies one position even when checking for text just outside a selection.
  node: { group: name === "inlineMath" ? "inline" : "block", inline: name === "inlineMath", atom: true, leafText: "\ufffc", renderText: "{source}", attrs: { tex: {}, source: {} } },
  addNodeView: () => Equation,
}));

export const isEquation = (node: RichNodeJSON) => node.type === "inlineMath" || node.type === "blockMath";

/** Keep the delimiters and whitespace from the source, including when its paragraph is edited. */
export function readEquations(text: string, blocks: readonly TextViewBlock[], parse: (text: string) => readonly RichNodeJSON[]) {
  const formulas: TextViewMath[] = [];
  const collect = (parts: readonly (TextViewBlock | TextViewInline)[], display: boolean) => {
    for (const part of parts) {
      if (part.type === "math") formulas.push({ tex: part.tex, display });
      if ("content" in part && part.content) collect(part.content, false);
      if ("children" in part && part.children) collect(part.children, true);
      if (part.type === "list") for (const item of part.items) collect(item.children, true);
      if (part.type === "table") for (const row of [part.head, ...(part.rows ?? [])]) for (const cell of row) collect(cell.content, false);
    }
  };
  collect(blocks, true);
  const marker = crypto.randomUUID();
  const atoms: RichNodeJSON[] = [];
  let masked = "", from = 0;
  // Look for the exact TeX NSH already read. A price can precede it, and code can quote it.
  for (const { 0: open, index } of text.matchAll(/(`+)[^]*?[^`]\1(?!`)|\\\\|\\[[(]|\$\$?/g)) {
    const formula = formulas[atoms.length];
    if (!formula) break;
    if (index < from || open.startsWith("`") || open === "\\\\") continue;
    const close = open === "\\[" ? "\\]" : open === "\\(" ? "\\)" : open;
    const body = text.slice(index + open.length).trimStart();
    const tex = formula.tex.trim();
    if (!body.startsWith(tex)) continue;
    const tail = body.slice(tex.length).trimStart();
    if (!tail.startsWith(close)) continue;
    masked += text.slice(from, index);
    from = text.length - tail.length + close.length;
    const source = text.slice(index, from);
    atoms.push({ type: formula.display ? "blockMath" : "inlineMath", attrs: { tex: formula.tex, source } });
    masked += formula.display ? `\n\n${marker}\n\n` : marker;
  }
  if (atoms.length !== formulas.length) return undefined;
  masked += text.slice(from);
  let next = 0;
  const restore = (node: RichNodeJSON): RichNodeJSON[] => {
    const atom = atoms[next];
    if (atom?.type === "blockMath" && node.type === "paragraph" && node.content?.length === 1 && node.content[0]?.text === marker) {
      next++;
      return [atom];
    }
    if (node.content) return [{ ...node, content: node.content.flatMap(restore) }];
    if (!node.text?.includes(marker) || node.marks?.some((mark) => mark.type === "code")) return [node];
    return node.text.split(marker).flatMap((text, index) => {
      const parts: RichNodeJSON[] = [];
      const before = atoms[next];
      if (index && before?.type === "inlineMath") {
        parts.push({ ...before, marks: node.marks });
        next++;
      }
      if (text) parts.push({ ...node, text });
      return parts;
    });
  };
  const nodes = parse(masked).flatMap(restore);
  return next === atoms.length ? nodes : undefined;
}

export function writeEquations(nodes: readonly RichNodeJSON[], serialize: (nodes: RichNodeJSON[]) => string) {
  const sources: string[] = [];
  let marker = "";
  const mask = (node: RichNodeJSON): RichNodeJSON => {
    if (isEquation(node)) {
      marker ||= crypto.randomUUID();
      sources.push(String(node.attrs?.source));
      const word = { type: "text", text: marker, marks: node.marks };
      return node.type === "blockMath" ? { type: "paragraph", content: [word] } : word;
    }
    return node.content ? { ...node, content: node.content.map(mask) } : node;
  };
  const text = serialize(nodes.map(mask));
  let next = 0;
  return marker ? text.replaceAll(marker, () => sources[next++] ?? "") : text;
}
