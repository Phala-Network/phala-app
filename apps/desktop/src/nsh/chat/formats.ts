// Replies and tables in the forms other apps paste or open.
import { type TextViewBlock, type TextViewDocument, type TextViewInline, type TextViewTable, TextView } from "nsh/base";

const escape = (text: string) => text.replace(/[&<>"]/g, (mark) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[mark]!);
const MONO = "font-family:Consolas,Menlo,monospace";
const CELL = "border:1px solid #bbb;padding:4px 8px";

/**
 * A document as HTML for a word processor or a mail. Word and Outlook read only
 * the styles on an element itself. Images become links: pasted, they would be
 * loaded, which tells their host who read the reply. Formulas stay TeX.
 */
export function toHtml({ blocks, footnotes = [] }: TextViewDocument): string {
  const notes = footnotes.map(({ index, children }) => `<div>[${index}] ${blocksHtml(children)}</div>`).join("");
  return blocksHtml(blocks) + (notes && `<hr>${notes}`);
}

const blocksHtml = (blocks: readonly TextViewBlock[] = []): string => blocks.map(blockHtml).join("");

function blockHtml(block: TextViewBlock): string {
  switch (block.type) {
    case "paragraph": return `<p${aligned(block.align)}>${inlineHtml(block.content)}</p>`;
    case "heading": return `<h${block.level}${aligned(block.align)}>${inlineHtml(block.content)}</h${block.level}>`;
    case "blockquote": return `<blockquote style="border-left:3px solid #bbb;margin-left:0;padding-left:12px">${blocksHtml(block.children)}</blockquote>`;
    case "list": {
      const items = block.items.map(({ checked, children }) => `<li>${checked === undefined ? "" : checked ? "☑ " : "☐ "}${itemHtml(children)}</li>`).join("");
      return block.ordered ? `<ol${block.start === undefined || block.start === 1 ? "" : ` start="${block.start}"`}>${items}</ol>` : `<ul>${items}</ul>`;
    }
    case "codeBlock": return `<pre style="${MONO};background:#f5f5f5;padding:8px">${escape(block.code)}</pre>`;
    case "math": return `<p style="${MONO}">${escape(block.tex)}</p>`;
    case "table": return tableHtml(block);
    case "rule": return "<hr>";
    case "details": return `<p><b>${inlineHtml(block.summary)}</b></p>${blocksHtml(block.children)}`;
    case "custom": return blocksHtml(block.children);
  }
}

/** Paragraphs of an item would stand apart from its mark. */
const itemHtml = (blocks: readonly TextViewBlock[]) => blocks.map((block, index) =>
  block.type === "paragraph" ? `${index ? "<br>" : ""}${inlineHtml(block.content)}` : blockHtml(block)).join("");

const aligned = (align?: string) => align && align !== "none" ? ` style="text-align:${align}"` : "";

const TAGS = { strong: "b", emphasis: "i", strikethrough: "s", underline: "u", superscript: "sup", subscript: "sub", small: "small", highlight: "mark" } as const;

const inlineHtml = (content: readonly TextViewInline[] = []): string => content.map((part) => {
  switch (part.type) {
    case "text": case "keyboard": return escape(part.text);
    case "code": return `<code style="${MONO}">${escape(part.code)}</code>`;
    case "link": return linkHtml(part.url, inlineHtml(part.content));
    case "image": return linkHtml(part.src, escape(part.alt || part.src));
    case "math": return escape(`$${part.tex}$`);
    case "break": return "<br>";
    case "footnoteReference": return `<sup>[${part.index}]</sup>`;
    case "textStyle": case "custom": return inlineHtml(part.content);
    default: return `<${TAGS[part.type]}>${inlineHtml(part.content)}</${TAGS[part.type]}>`;
  }
}).join("");

const linkHtml = (url: string, content: string) => /^(https?|mailto):/i.test(url) ? `<a href="${escape(url)}">${content}</a>` : content;

export function tableHtml({ align = [], head, rows = [] }: TextViewTable): string {
  const row = (cells: TextViewTable["head"], tag: "th" | "td") => {
    let column = 0;
    return `<tr>${cells.map(({ content, colspan = 1 }) => {
      const side = align[column];
      column += colspan;
      return `<${tag}${colspan > 1 ? ` colspan="${colspan}"` : ""} style="${CELL}${side && side !== "none" ? `;text-align:${side}` : ""}">${inlineHtml(content)}</${tag}>`;
    }).join("")}</tr>`;
  };
  return `<table border="1" cellspacing="0" style="border-collapse:collapse">${head.length ? `<thead>${row(head, "th")}</thead>` : ""}<tbody>${rows.map((cells) => row(cells, "td")).join("")}</tbody></table>`;
}

/** The cells as text. A cell over several columns leaves the next ones empty. */
const cellsOf = ({ head, rows = [] }: TextViewTable) => [...(head.length ? [head] : []), ...rows].map((cells) =>
  cells.flatMap(({ content, colspan = 1 }) => [TextView.plainText({ blocks: [{ type: "paragraph", content }] }), ...Array<string>(colspan - 1).fill("")]));

/** What spreadsheets take from the clipboard, one cell for each tab. */
export const toTsv = (table: TextViewTable) => cellsOf(table).map((cells) => cells.map((text) => text.replace(/\s+/g, " ")).join("\t")).join("\n");

/**
 * RFC 4180, with the mark by which Excel knows UTF-8. A cell that a spreadsheet
 * would run as a formula gets a quote before it, as OWASP advises; numbers do not.
 */
export const toCsv = (table: TextViewTable) => `\ufeff${cellsOf(table).map((cells) => cells.map((text) => {
  const safe = /^[=+\-@\t\r]/.test(text) && !/^[+-]?[\d.,\s]+%?$/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}).join(",")).join("\r\n")}\r\n`;
