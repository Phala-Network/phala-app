// A document as a Word file (ECMA-376). It holds words and their form alone: no scripts,
// nothing that is loaded, and nothing of who wrote it or when. A picture becomes its link.
import { latexToOmml } from "@quirekit/math-omml";
import type { TextViewBlock, TextViewDocument, TextViewInline, TextViewTable } from "nsh/base";
import type { Bytes } from "../service/bytes";
import { writeZip } from "./zip-write";

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
/** A letter that XML does not take would make Word refuse the file. */
const clean = (text: string) => text.replace(/[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, "");
const escape = (text: string) => clean(text).replace(/[&<>"]/g, (mark) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[mark]!);

interface Look { bold?: boolean; italic?: boolean; strike?: boolean; underline?: boolean; code?: boolean; link?: boolean; raised?: "superscript" | "subscript" }

/** In the order that the standard asks for. */
const lookXml = ({ bold, italic, strike, underline, code, link, raised }: Look) => {
  const parts = [
    link && '<w:rStyle w:val="Hyperlink"/>', code && '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/>', bold && "<w:b/>", italic && "<w:i/>", strike && "<w:strike/>",
    underline && '<w:u w:val="single"/>', raised && `<w:vertAlign w:val="${raised}"/>`,
  ].filter(Boolean).join("");
  return parts && `<w:rPr>${parts}</w:rPr>`;
};

const DEEPEST = 8;

export function toDocx({ blocks, footnotes = [] }: TextViewDocument): Bytes {
  const links = new Map<string, string>();
  /** The first number of each numbered list. */
  const lists: number[] = [];

  const run = (text: string, look: Look) => text.split("\n").map((line, index) =>
    `<w:r>${lookXml(look)}${index ? "<w:br/>" : ""}${line.split("\t").map((piece) => piece && `<w:t xml:space="preserve">${escape(piece)}</w:t>`).join("<w:tab/>")}</w:r>`).join("");
  const equation = (tex: string, display: boolean, look: Look = {}) => {
    const result = latexToOmml(clean(tex), { display });
    return result.ok && !result.losses.length ? result.xml : run(tex, { ...look, code: true });
  };
  const linked = (url: string, content: string) => {
    if (!/^(?:https?|mailto):/i.test(url)) return content;
    if (!links.has(url)) links.set(url, `link${links.size + 1}`);
    return `<w:hyperlink r:id="${links.get(url)}">${content}</w:hyperlink>`;
  };
  const inline = (content: readonly TextViewInline[] = [], look: Look = {}): string => content.map((part): string => {
    switch (part.type) {
      case "text": case "keyboard": return run(part.text, look);
      case "code": return run(part.code, { ...look, code: true });
      case "math": return equation(part.tex, false, look);
      case "break": return "<w:r><w:br/></w:r>";
      case "link": return look.link ? inline(part.content, look) : linked(part.url, inline(part.content, { ...look, link: true }));
      case "image": return look.link ? run(part.alt || part.src, look) : linked(part.src, run(part.alt || part.src, { ...look, link: true }));
      case "strong": return inline(part.content, { ...look, bold: true });
      case "emphasis": return inline(part.content, { ...look, italic: true });
      case "strikethrough": return inline(part.content, { ...look, strike: true });
      case "underline": return inline(part.content, { ...look, underline: true });
      case "superscript": return inline(part.content, { ...look, raised: "superscript" });
      case "subscript": return inline(part.content, { ...look, raised: "subscript" });
      case "footnoteReference": return run(`[${part.index}]`, { ...look, raised: "superscript" });
      default: return inline(part.content, look);
    }
  }).join("");

  const sideOf = (align?: string) => align === "center" || align === "right" ? `<w:jc w:val="${align}"/>` : "";
  const paragraph = (content: string, form = "") => `<w:p>${form && `<w:pPr>${form}</w:pPr>`}${content}</w:p>`;
  const table = ({ align = [], head, rows = [] }: TextViewTable) => {
    const all = [...(head.length ? [head] : []), ...rows];
    const columns = Math.max(1, ...all.map((row) => row.reduce((sum, { colspan = 1 }) => sum + colspan, 0)));
    const width = Math.floor(9000 / columns);
    return `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid>${`<w:gridCol w:w="${width}"/>`.repeat(columns)}</w:tblGrid>${all.map((row, at) => {
      let column = 0;
      const cells = row.map(({ content, colspan = 1 }) => {
        const side = sideOf(align[column]);
        column += colspan;
        return `<w:tc><w:tcPr><w:tcW w:w="${width * colspan}" w:type="dxa"/>${colspan > 1 ? `<w:gridSpan w:val="${colspan}"/>` : ""}</w:tcPr>${paragraph(inline(content, { bold: at === 0 && head.length > 0 }), side)}</w:tc>`;
      });
      // A row without all its cells is a damaged table.
      for (; column < columns; column++) cells.push(`<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/></w:tcPr>${paragraph("")}</w:tc>`);
      return `<w:tr>${cells.join("")}</w:tr>`;
    }).join("")}</w:tbl>${paragraph("")}`;
  };

  /** `indent`: how deep in quotes it is. `item`: the list around it, and whether the mark is still to come. */
  const block = (part: TextViewBlock, indent: number, item?: { form: string; depth: number; begun: boolean }): string => {
    const left = (item ? 720 * (item.depth + 1) : 0) + 480 * indent;
    const form = () => {
      if (item && !item.begun) { item.begun = true; return item.form; }
      return left ? `<w:ind w:left="${left}"/>` : "";
    };
    switch (part.type) {
      case "paragraph": return paragraph(inline(part.content, indent ? { italic: true } : {}), form() + sideOf(part.align));
      case "heading": return paragraph(inline(part.content), `<w:pStyle w:val="Heading${Math.min(6, Math.max(1, part.level))}"/>${form()}${sideOf(part.align)}`);
      case "codeBlock": {
        // The standard has a number before the color, and room after it.
        const shade = '<w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/>', own = form();
        return paragraph(run(part.code, { code: true }), own.startsWith("<w:numPr>") ? own + shade : shade + own);
      }
      case "math": return paragraph(equation(part.tex, true), form());
      case "rule": return paragraph("", '<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="AAAAAA"/></w:pBdr>');
      case "table": return table(part);
      case "blockquote": return all(part.children, indent + 1, item);
      case "details": return paragraph(inline(part.summary, { bold: true }), form()) + all(part.children, indent, item);
      case "list": {
        const depth = Math.min(DEEPEST, item ? item.depth + 1 : 0);
        const number = part.ordered ? 1 + lists.push(part.start ?? 1) : 1;
        return part.items.map(({ checked, children }) => {
          const own = { form: `<w:numPr><w:ilvl w:val="${depth}"/><w:numId w:val="${number}"/></w:numPr>`, depth, begun: false };
          const box: TextViewInline[] = checked === undefined ? [] : [{ type: "text", text: checked ? "☑ " : "☐ " }];
          const [first, ...rest] = children;
          const begins = first?.type === "paragraph" || first?.type === "heading" ? { ...first, content: [...box, ...(first.content ?? [])] } : first;
          return begins ? all([begins, ...rest], indent, own) : paragraph("", own.form);
        }).join("");
      }
      case "custom": return all(part.children ?? [], indent, item);
    }
  };
  const all = (parts: readonly TextViewBlock[], indent: number, item?: Parameters<typeof block>[2]) => parts.map((part) => block(part, indent, item)).join("");

  const body = all(blocks, 0) + footnotes.map(({ index, children }) => paragraph(run(`[${index}]`, {})) + all(children, 1)).join("");
  const level = (at: number, ordered: boolean) => `<w:lvl w:ilvl="${at}"><w:start w:val="1"/><w:numFmt w:val="${ordered ? "decimal" : "bullet"}"/><w:lvlText w:val="${ordered ? `%${at + 1}.` : "•"}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${720 * (at + 1)}" w:hanging="360"/></w:pPr></w:lvl>`;
  const levels = (ordered: boolean) => Array.from({ length: DEEPEST + 1 }, (_, at) => level(at, ordered)).join("");
  const SIZES = [36, 30, 26, 24, 22, 22];

  return writeZip({
    "[Content_Types].xml": `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${[["document", "document.main"], ["styles", "styles"], ["numbering", "numbering"]].map(([name, type]) => `<Override PartName="/word/${name}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${type}+xml"/>`).join("")}</Types>`,
    "_rels/.rels": `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
    "word/_rels/document.xml.rels": `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${["styles", "numbering"].map((name) => `<Relationship Id="${name}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${name}" Target="${name}.xml"/>`).join("")}${[...links].map(([url, id]) => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${escape(url)}" TargetMode="External"/>`).join("")}</Relationships>`,
    "word/styles.xml": `${HEAD}<w:styles ${W}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Microsoft YaHei" w:cs="Calibri"/><w:sz w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>${SIZES.map((size, at) => `<w:style w:type="paragraph" w:styleId="Heading${at + 1}"><w:name w:val="heading ${at + 1}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="120"/><w:outlineLvl w:val="${at}"/></w:pPr><w:rPr><w:b/><w:sz w:val="${size}"/></w:rPr></w:style>`).join("")}<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr></w:style><w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:tblPr><w:tblBorders>${["top", "left", "bottom", "right", "insideH", "insideV"].map((side) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="AAAAAA"/>`).join("")}</w:tblBorders></w:tblPr></w:style></w:styles>`,
    "word/numbering.xml": `${HEAD}<w:numbering ${W}><w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>${levels(false)}</w:abstractNum><w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="hybridMultilevel"/>${levels(true)}</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>${lists.map((start, at) => `<w:num w:numId="${at + 2}"><w:abstractNumId w:val="1"/>${Array.from({ length: DEEPEST + 1 }, (_, depth) => `<w:lvlOverride w:ilvl="${depth}"><w:startOverride w:val="${start}"/></w:lvlOverride>`).join("")}</w:num>`).join("")}</w:numbering>`,
    "word/document.xml": `${HEAD}<w:document ${W}><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>`,
  });
}
