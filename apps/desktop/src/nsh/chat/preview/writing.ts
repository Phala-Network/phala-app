// A document in Markdown as NSH's editor shows it, and back. What the editor cannot hold as it is, is not
// opened here but as its source. A block that nobody touched keeps the letters it had, as the editor
// writes Markdown in its own way.
import { characterCount, createRichEditor, defineExtension, RichEditorPlugin, type RichEditorSession, type RichNodeJSON, setTextSelection, StarterKit, TableKit, type TextViewBlock } from "nsh/base";
import { MAX_DOCUMENT } from "../engine/documents";
import { MAX_STORED } from "../engine/stored";
import { isHeavy, readReply } from "../markdown-document";
import { equations, isEquation, readEquations, writeEquations } from "./WritingMath";

/** The blocks that know where they came from. */
const BLOCKS = ["paragraph", "heading", "blockquote", "bulletList", "orderedList", "taskList", "codeBlock", "horizontalRule", "table", "blockMath"];
const extensions = [
  // Pictures are left out: the editor would load them, which tells their server who reads. Nor does it write other marks than were typed.
  StarterKit.configure({ image: false, trailingNode: false, typography: false, link: { openOnClick: false } }), TableKit, ...equations,
  defineExtension({ name: "origin", addGlobalAttributes: () => [{ types: BLOCKS, attributes: { block: { default: null, rendered: false } } }] }),
];

/** Reads and writes pieces. One for all documents, as making one takes longer than its work. */
let desk: RichEditorSession | undefined;
const scratch = () => desk ??= createRichEditor({ extensions });
const nodesOf = (markdown: string): readonly RichNodeJSON[] => {
  scratch().setContent(markdown, "markdown");
  return scratch().getJSON().content ?? [];
};
const hasFormula = (blocks: readonly TextViewBlock[]) => JSON.stringify(blocks).includes('"type":"math"');
/** What the editor writes, where a reply would take a bracket or a price for a formula: `\\[a\\]`, `$a$`. To the editor they are letters. Code is matched too, so that nothing in it changes. */
const written = () => {
  const text = scratch().getMarkdown().trimEnd().replace(/(`+)[^]*?[^`]\1(?!`)|\\\\|\\\[((?:[^[\]\\\n]|\\[^[\]\n])*)\\\](?![([:])|\\\[/g, (found, code?: string, inside?: string) =>
    code || found === "\\\\" ? found : inside !== undefined && !/^[ x]?$/i.test(inside) ? `[${inside}]` : `&#91;${found.slice(2)}`);
  return hasFormula(readReply(text).blocks) ? text.replace(/(`+)[^]*?[^`]\1(?!`)|\$/g, (found) => found === "$" ? "\\$" : found) : text;
};
const markdownOf = (content: readonly RichNodeJSON[]): string => writeEquations(content, (nodes) => {
  scratch().setContent({ type: "doc", content: nodes });
  return written();
});

interface Piece {
  /** With all its letters. */
  source: string;
  /** What is between it and the next. */
  gap: string;
}
/** With another mark another list begins. */
const markOf = (line: string) => { const found = /^ {0,3}(?:([-*+])|\d{1,9}([.)]))(?:\s|$)/.exec(line); return found?.[1] ?? found?.[2]; };
const HEADING = /^#{1,6}(?:\s|$)/;
const FENCE = /^\s*(`{3,}(?!.*`)|~{3,})/;

/** The blocks of a text. Lists, code, formulas and HTML stay whole. `lead` is what is before the first. */
function piecesIn(text: string): { lead: string; pieces: Piece[] } {
  const spans: { from: number; to: number; first: string }[] = [];
  let at = 0, open = "", ended = true;
  for (const line of text.split("\n")) {
    const from = at, last = spans.at(-1);
    at += line.length + 1;
    const end = from + line.trimEnd().length;
    if (open) {
      last!.to = end;
      if (open === "$$" ? line.trim().endsWith("$$") : new RegExp(`^ {0,3}${open[0]}{${open.length},}\\s*$`).test(line)) open = "";
      continue;
    }
    if (!line.trim()) { ended = true; continue; }
    const goesOn = last && (ended ? /^(?: {2,}|\t)/.test(line) || (markOf(line) && markOf(line) === markOf(last.first)) : !HEADING.test(line)) && !HEADING.test(last.first);
    if (goesOn) last.to = end;
    else spans.push({ from, to: end, first: line });
    ended = false;
    open = FENCE.exec(line)?.[1] ?? (/^\s*\$\$(?!.*\$\$)/.test(line) ? "$$" : "");
  }
  return { lead: text.slice(0, spans[0]?.from), pieces: spans.map(({ from, to }, index) => ({ source: text.slice(from, to), gap: text.slice(to, spans[index + 1]?.from) })) };
}

/** Compare all fields except list spacing, which depends on what follows.
 * On the web, NSH and readReply can return the same fields in different orders. */
const form = (blocks: readonly TextViewBlock[]) => JSON.stringify(blocks, (key, value: unknown) => {
  if (key === "loose") return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
});

/** What the editor makes of a text. Nothing when what it would write is not the same document: one with a picture, HTML or a footnote. */
function held(text: string): readonly RichNodeJSON[] | undefined {
  const { blocks, footnotes } = readReply(text);
  const read = form(blocks);
  if (footnotes?.length) return undefined;
  if (read.includes('"type":"math"')) {
    const nodes = readEquations(text, blocks, nodesOf);
    return nodes && form(readReply(markdownOf(nodes)).blocks) === read ? nodes : undefined;
  }
  const nodes = nodesOf(text);
  return form(readReply(written()).blocks) === read ? nodes : undefined;
}

export interface Writing {
  session: RichEditorSession;
  /** The document now, in Markdown. */
  read(): string;
  /** What is selected, in Markdown and without the room at its ends, with its place and what is around it. */
  passage(): { text: string; before: string; after: string; from: number; to: number } | undefined;
  /** Puts Markdown in this place, as one step to undo. False when the editor cannot hold it. */
  replace(markdown: string, place: { from: number; to: number }): boolean;
  revise(markdown: string): boolean | "plain";
  dispose(): void;
}

/** How long a node is, as ProseMirror counts. */
const sizeOf = (node: RichNodeJSON): number => node.type === "text" ? node.text!.length : isEquation(node) || ["hardBreak", "horizontalRule"].includes(node.type) ? 1
  : 2 + (node.content ?? []).reduce((sum, child) => sum + sizeOf(child), 0);
const isInline = ({ type }: RichNodeJSON) => type === "text" || type === "hardBreak" || type === "inlineMath";

/** The paragraphs, headings, cells and code of a document, with their places. */
function runsOf(nodes: readonly RichNodeJSON[] = [], at = 0, runs: { from: number; text: string }[] = []): typeof runs {
  for (const node of nodes) {
    const inside = node.content ?? [];
    if (inside.some(isInline)) runs.push({ from: at + 1, text: inside.map(({ type, text }) => type === "text" ? text : "\n").join("") });
    else runsOf(inside, at + 1, runs);
    at += sizeOf(node);
  }
  return runs;
}

/** What of these nodes is between two places. */
function cut(nodes: readonly RichNodeJSON[], from: number, to: number, at = 0): RichNodeJSON[] {
  return nodes.flatMap((node): RichNodeJSON[] => {
    const start = at, end = (at += sizeOf(node));
    if (end <= from || start >= to) return [];
    if (node.type === "text") return [{ ...node, text: node.text!.slice(Math.max(0, from - start), to - start) }];
    return [node.content ? { ...node, content: cut(node.content, from, to, start + 1) } : node];
  });
}

/** Map a selection across one replacement, retaining its direction. */
export function positionMap(before: string, after: string) {
  let left = 0, right = 0;
  const common = Math.min(before.length, after.length);
  while (left < common && before[left] === after[left]) left++;
  while (right < common - left && before.at(-1 - right) === after.at(-1 - right)) right++;
  return (at: number) => at <= left ? at : at >= before.length - right ? at + after.length - before.length : Math.min(at, after.length - right);
}

// One code unit per editor position, including the two edges of a block.
export const positions = (nodes: readonly RichNodeJSON[]): string => nodes.map((node) =>
  isEquation(node) ? "\ufffc" : node.text ?? (sizeOf(node) === 1 ? "\n" : "\u0002" + positions(node.content ?? []) + "\u0003")).join("");

/** Translate text positions to and from the Markdown, skipping block edges and markup. */
export function sourcePositions(session: RichEditorSession, markdown: string) {
  const spans: { rich: number; plain: number; length: number }[] = [];
  let plain = 0;
  const walk = (nodes: readonly RichNodeJSON[], rich: number) => {
    for (const node of nodes) {
      if (node.text) {
        // Escapes split a run of visible letters into several pieces of source.
        for (let i = 0; i < node.text.length;) {
          const whole = i === 0 ? markdown.indexOf(node.text, plain) : -1;
          const at = whole >= 0 ? whole : markdown.indexOf(node.text.charAt(i), plain);
          if (at < 0) break;
          let length = 1;
          while (i + length < node.text.length && markdown[at + length] === node.text[i + length]) length++;
          spans.push({ rich: rich + i, plain: at, length });
          plain = at + length;
          i += length;
        }
      } else if (isEquation(node) && typeof node.attrs?.source === "string") {
        const start = markdown.indexOf(node.attrs.source, plain);
        if (start >= 0) {
          spans.push({ rich, plain: start, length: 0 });
          plain = start + node.attrs.source.length;
          spans.push({ rich: rich + 1, plain, length: 0 });
        }
      } else if (node.content) walk(node.content, rich + 1);
      rich += sizeOf(node);
    }
  };
  walk(session.doc.content ?? [], 0);
  const map = (from: "rich" | "plain", to: "rich" | "plain") => (at: number) => {
    const span = spans.findLast((one) => one[from] <= at);
    return span ? span[to] + Math.min(span.length, at - span[from]) : spans[0]?.[to] ?? 0;
  };
  return { plain: map("rich", "plain"), rich: map("plain", "rich") };
}

const isBlank = (gap: string) => /\n[^\S\n]*\n/.test(gap);

/** Opens a document to write in it. Nothing when the editor cannot hold it as it is. `onFull` is told of a paste that does not fit and was refused. */
export function openWriting(markdown: string, onFull?: () => void): Writing | undefined {
  if (markdown.length > MAX_STORED || isHeavy(markdown)) return undefined;
  const plain = (text: string) => text.replace(/\r\n?/g, "\n");
  const { lead, pieces } = piecesIn(markdown);
  const nodes = held(plain(markdown));
  const read = pieces.map(({ source }) => readReply(plain(source)).blocks);
  // Each piece must be by itself what it is in the whole, and each of its blocks one of the editor's.
  if (!nodes || form(read.flat()) !== form(readReply(plain(markdown)).blocks) || (pieces.length && read.flat().length !== nodes.length)) return undefined;
  const origin = read.flatMap((blocks, block) => blocks.map(() => block));
  const session: RichEditorSession = createRichEditor({
    extensions: [...extensions, defineExtension({ name: "limit", addProseMirrorPlugins: () => [
      // By itself the limit would cut a paste. So it is refused whole before.
      new RichEditorPlugin("whole").handlePaste((_, { text }) => {
        const { from, to } = rangeOf(session);
        const fits = session.characters() - session.textBetween(from, to, "").length + text.length <= MAX_DOCUMENT;
        if (!fits) onFull?.();
        return !fits;
      }),
      characterCount({ limit: MAX_DOCUMENT, autoTrim: false }),
    ] })],
    content: { type: "doc", content: pieces.length ? nodes.map((node, at) => ({ ...node, attrs: { ...node.attrs, block: origin[at] } })) : [{ type: "paragraph" }] },
  });
  /** Blocks that stand together and came from the same piece. */
  const groups = () => {
    const found: { block?: number; nodes: RichNodeJSON[] }[] = [];
    for (const node of session.getJSON().content ?? []) {
      const block = typeof node.attrs?.block === "number" && node.attrs.block < pieces.length ? node.attrs.block : undefined;
      if (block !== undefined && found.at(-1)?.block === block) found.at(-1)!.nodes.push(node);
      else found.push({ block, nodes: [node] });
    }
    return found;
  };
  // As the session has them: it fills in what was left out.
  const forms = pieces.length ? groups().map(({ nodes }) => JSON.stringify(nodes)) : [];
  // Keep each version's original spacing through Undo and Redo.
  const leads = new Map([[0, lead]]);
  const ends = new Set([pieces.length - 1]);
  /** What comes now is another step to undo than what was before. This is how `closeHistory` of ProseMirror does it. */
  const newStep = () => session.dispatch({ steps: [], meta: { closeHistory$: true } });

  return {
    session,
    read() {
      let text = "";
      let before: { block?: number; same: boolean } | undefined;
      for (const { block, nodes } of groups()) {
        const same = block !== undefined && JSON.stringify(nodes) === forms[block];
        const own = same ? pieces[block]!.source : markdownOf(nodes);
        if (!own.trim()) continue;
        const gap = before?.block !== undefined && block === before.block + 1 ? pieces[before.block]!.gap : "\n\n";
        // Without an empty line these could become one.
        text += before ? (isBlank(gap) || (before.same && same) ? gap : "\n\n") : block === undefined ? "" : leads.get(block) ?? "";
        text += own;
        before = { block, same };
      }
      return text + (before?.block !== undefined && ends.has(before.block) ? pieces[before.block]?.gap ?? "" : "");
    },
    revise(markdown) {
      if (session.composing || !session.isEditable) return false;
      const next = openWriting(markdown);
      if (!next) return "plain";
      const offset = pieces.length;
      const content = (next.session.doc.content ?? []).map((node) => {
        const block = node.attrs?.block;
        return typeof block === "number" ? { ...node, attrs: { ...node.attrs, block: block + offset } } : node;
      });
      next.dispose();
      const source = piecesIn(markdown);
      leads.set(offset, source.lead);
      pieces.push(...source.pieces);
      ends.add(pieces.length - 1);
      const before = positions(session.doc.content ?? []);
      const map = positionMap(before, positions(content));
      const selection = session.selection;
      newStep();
      const revision = session.revision;
      session.dispatch({
        steps: [{ stepType: "replace", from: 0, to: before.length, slice: { content } }],
        selection: selection.type === "text" ? { type: "text", anchor: map(selection.anchor ?? 1), head: map(selection.head ?? 1) } : undefined,
      });
      if (revision === session.revision) return false;
      for (const { block, nodes } of groups()) if (block !== undefined) forms[block] = JSON.stringify(nodes);
      newStep();
      return true;
    },
    passage() {
      let { from, to } = rangeOf(session);
      // The edges of blocks have no letter.
      const isRoom = (at: number) => /^\s?$/.test(session.textBetween(at, at + 1, "\n"));
      while (from < to && isRoom(from)) from++;
      while (to > from && isRoom(to - 1)) to--;
      if (from === to) return undefined;
      const nodes = session.getJSON().content ?? [];
      const inside = cut(nodes, from, to);
      // Of one paragraph, heading or cell only the words.
      const runs = runsOf(nodes).filter((run) => run.from + run.text.length > from && run.from < to);
      let one = inside;
      while (one.length === 1 && one[0]!.content && !one[0]!.content.some(isInline)) one = one[0]!.content;
      const text = markdownOf(runs.length === 1 && one.length === 1 && one[0]?.type !== "codeBlock" ? [{ type: "paragraph", content: one[0]?.content ?? one }] : inside);
      const end = nodes.reduce((sum, node) => sum + sizeOf(node), 0);
      return text.trim() ? { text, before: session.textBetween(0, from, "\n"), after: session.textBetween(to, end, "\n"), from, to } : undefined;
    },
    replace(markdown, { from, to }) {
      const nodes = markdown.length > MAX_DOCUMENT || isHeavy(markdown) ? undefined : held(plain(markdown));
      if (!nodes) return false;
      newStep();
      session.dispatch({ steps: [], selection: { type: "text", anchor: from, head: to } });
      const size = session.characters("nodeSize");
      const edges = session.getJSON().content!.reduce<number[]>((all, node) => [...all, all.at(-1)! + sizeOf(node)], [0]);
      const [start, end] = [edges.findLast((edge) => edge <= from)!, edges.find((edge) => edge >= to)!];
      const words = nodes.length === 1 && nodes[0]!.type === "paragraph" ? nodes[0]!.content ?? [] : nodes;
      // In a cell a line that only ends in the source would not be there again.
      const inCell = session.getJSON().content![edges.indexOf(start)]?.type === "table";
      // In place of whole blocks it is blocks of its own, and no heading because one of them was.
      if (session.textBetween(from, to, "\n").trim().includes("\n") && !session.textBetween(start, from, "") && !session.textBetween(to, end, "")) {
        const before = session.revision;
        session.dispatch({ steps: [{ stepType: "replace", from: start, to: end, slice: { content: [...nodes] } }] });
        if (session.revision === before) return false;
      } else if (!session.insertContent(words.flatMap((node) => inCell && node.text?.split("\n").flatMap((text, line) => [...line ? [{ type: "hardBreak" }] : [], ...text ? [{ ...node, text }] : []]) || [node]))) return false;
      // At the end of what came in: it would stand in the next paragraph.
      session.run(setTextSelection(Math.max(from, to + session.characters("nodeSize") - size)));
      newStep();
      return true;
    },
    dispose: () => session.dispose(),
  };
}

/** The selection, from its start to its end. */
export function rangeOf(session: RichEditorSession): { from: number; to: number } {
  const { anchor = 0, head = 0, type } = session.selection as { type?: string; anchor?: number; head?: number };
  // Everything, as Ctrl+A selects it.
  if (type === "all") return { from: 0, to: session.characters("nodeSize") };
  if (type === "node") {
    const node = session.nodeAt(anchor);
    if (node && isEquation(node)) return { from: anchor, to: anchor + 1 };
  }
  return type === "text" ? { from: Math.min(anchor, head), to: Math.max(anchor, head) } : { from: 0, to: 0 };
}

/** How many letters of a text count for the limit: as the editor shows it, or all of its Markdown where that is edited. */
export function lettersIn(markdown: string): number {
  // Shown, a text is never longer.
  const writing = markdown.length > MAX_DOCUMENT ? openWriting(markdown) : undefined;
  const letters = writing?.session.characters() ?? markdown.length;
  writing?.dispose();
  return letters;
}
