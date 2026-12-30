import { expect, test } from "nsh/test";
import { deflateRawSync } from "zlib";
import { contextOf } from "../engine/wire";
import { fit, sizeOf, tidy } from "./document";
import { type OfficeKind, readOffice } from "./office";

const encode = (text: string) => new TextEncoder().encode(text);

/** A zip file with these parts, or with `claimed` entries as its directory says. */
function zip(parts: Record<string, string>, claimed?: number): Uint8Array {
  const chunks: Uint8Array[] = [];
  const directory: Uint8Array[] = [];
  let at = 0;
  for (const [path, text] of Object.entries(parts)) {
    const name = encode(path);
    const packed = deflateRawSync(encode(text));
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(26, name.length, true);
    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true);
    entry.setUint16(10, 8, true);
    entry.setUint32(20, packed.length, true);
    entry.setUint16(28, name.length, true);
    entry.setUint32(42, at, true);
    chunks.push(new Uint8Array(local.buffer), name, packed);
    directory.push(new Uint8Array(entry.buffer), name);
    at += 30 + name.length + packed.length;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(10, claimed ?? Object.keys(parts).length, true);
  end.setUint32(16, at, true);
  return Uint8Array.from([...chunks, ...directory, new Uint8Array(end.buffer)].flatMap((chunk) => [...chunk]));
}

const open = (file: Uint8Array, kind: OfficeKind) => readOffice(file, kind, new AbortController().signal);
const trouble = async (file: Uint8Array, kind: OfficeKind) => open(file, kind).then(() => "read", (error: { trouble?: string }) => error.trouble);
const relationships = (...targets: [string, string][]) => `<Relationships>${targets.map(([type, target], index) => `<Relationship Id="r${index}" Type="http://x/${type}" Target="${target}"/>`).join("")}</Relationships>`;

test("a Word file gives its paragraphs, tables and footnotes, each text once", async () => {
  const { pieces } = await open(zip({
    "word/document.xml": `<?xml version="1.0"?><!-- <w:t>no</w:t> --><w:document><w:body>
      <w:p><w:r><w:t>季度报告 &amp; plan</w:t></w:r><w:r><w:tab/><w:t xml:space="preserve"> A&#x42;</w:t></w:r></w:p>
      <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Item</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Cost</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
      <w:p><w:r><mc:AlternateContent><mc:Choice><w:t>shape</w:t></mc:Choice><mc:Fallback><w:t>shape</w:t></mc:Fallback></mc:AlternateContent><w:delText>gone</w:delText></w:r></w:p>
    </w:body></w:document>`,
    "word/footnotes.xml": "<w:footnotes><w:p><w:t>A note</w:t></w:p></w:footnotes>",
  }), "docx");
  expect(pieces).toEqual(["季度报告 & plan\t AB\nItem\tCost\nshape\n\nA note"]);
});

test("slides come in the order they are shown, with their notes", async () => {
  const { pieces, unit } = await open(zip({
    "ppt/presentation.xml": '<p:sldIdLst><p:sldId id="256" r:id="r1"/><p:sldId id="257" r:id="r0"/></p:sldIdLst>',
    "ppt/_rels/presentation.xml.rels": relationships(["slide", "slides/slide1.xml"], ["slide", "/ppt/slides/slide2.xml"]),
    "ppt/slides/slide1.xml": "<a:p><a:t>Last</a:t></a:p>",
    "ppt/slides/slide2.xml": "<a:p><a:t>First</a:t></a:p>",
    "ppt/slides/_rels/slide2.xml.rels": relationships(["notesSlide", "../notesSlides/n.xml"]),
    "ppt/notesSlides/n.xml": "<a:p><a:t>Smile</a:t></a:p><a:p><a:fld><a:t>7</a:t></a:fld></a:p>",
  }), "pptx");
  expect({ pieces, unit }).toEqual({ pieces: ["[Slide 1]\nFirst\n\nNotes: Smile", "[Slide 2]\nLast"], unit: "slide" });
});

test("cells keep their columns, and dates are dates", async () => {
  const { pieces } = await open(zip({
    "xl/workbook.xml": '<sheets><sheet name="Costs" r:id="r0"/><sheet name="Old" state="hidden" r:id="r0"/></sheets>',
    "xl/_rels/workbook.xml.rels": relationships(["worksheet", "worksheets/sheet1.xml"], ["sharedStrings", "sharedStrings.xml"], ["styles", "styles.xml"]),
    "xl/sharedStrings.xml": "<sst><si><r><t>Ser</t></r><r><t>ver</t></r><rPh><t>phonetic</t></rPh></si></sst>",
    "xl/styles.xml": '<numFmts><numFmt numFmtId="164" formatCode="[Red]yyyy-mm"/><numFmt numFmtId="165" formatCode="0 &quot;days&quot;"/></numFmts><cellStyleXfs><xf numFmtId="14"/></cellStyleXfs><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="165"/></cellXfs>',
    "xl/worksheets/sheet1.xml": '<row><c r="A1" t="s"><v>0</v></c><c r="C1" s="1"><v>46386.5</v></c><c r="D1" s="2"><v>30</v></c></row><row><c r="B2" t="b"><v>1</v></c><c t="inlineStr"><is><t>two\nlines</t></is></c><c r="XFD2"><v>1</v></c></row>',
  }), "xlsx");
  expect(pieces[0]).toBe(`[Sheet: Costs]\nServer\t\t2026-12-30 12:00:00\t30\n\tTRUE\ttwo lines${"\t".repeat(64)}1`);
  expect(pieces[1]!.startsWith("[Sheet: Old (hidden)]")).toBe(true);
});

test("a file that claims or unpacks too much, or is broken, is refused", async () => {
  expect(await trouble(encode("not a zip file at all, only some words"), "docx")).toBe("damaged");
  expect(await trouble(zip({ "word/document.xml": "" }, 60_000), "docx")).toBe("unpacked");
  expect(await trouble(zip({ "word/document.xml": " ".repeat(65 * 1024 * 1024) }), "docx")).toBe("unpacked");
  expect(await trouble(Uint8Array.of(0xd0, 0xcf, 0x11, 0xe0), "xlsx")).toBe("password");
  expect(await trouble(zip({ "word/document.xml": "<w:p/>" }), "docx")).toBe("noText");
  // Nothing in it ends, so a careless pattern would look for each end through all of it.
  const started = Date.now();
  expect(await trouble(zip({ "word/document.xml": '<w:p a="'.repeat(500_000) + "<!--".repeat(500_000) }), "docx")).toBe("noText");
  expect(Date.now() - started < 5000).toBe(true);
});

test("a long document ends after a whole page, and the model is told", () => {
  const pages = ["one", "two", "three"].map((word) => word.repeat(100));
  const document = { unit: "page" as const, pieces: pages, of: 9 };
  const cut = fit(document, sizeOf(pages[0]!) + sizeOf(pages[1]!) + 10);
  expect(cut).toEqual({ text: `${pages[0]}\n\n${pages[1]}`, extent: { unit: "page", read: 2, of: 9 } });
  expect(fit(document, 5000).extent).toEqual({ unit: "page", read: 3, of: 9 });
  const context = contextOf({ messages: [{ role: "user", id: "m", parentId: null, createdAt: 0, parts: [{ type: "file", id: "f", name: "a.pdf", mediaType: "application/pdf", size: 1, ...cut }] }] });
  expect(JSON.stringify(context)).toContain("File: a.pdf (only the first 2 of 9 pages, the rest was left out)");

  const lines = fit({ unit: "percent", pieces: ["a line\n".repeat(100)], of: 1 }, 400);
  expect(lines.text.endsWith("a line")).toBe(true);
  expect(lines.extent).toEqual({ unit: "percent", read: 49, of: 100 });
  expect(fit({ unit: "percent", pieces: ["short"], of: 1 }, 400)).toEqual({ text: "short", extent: undefined });
});

test("letters that only look right become the usual ones, and Chinese punctuation stays", () => {
  expect(tidy("⼈⼯智能，（ﬁle）\u0000 \r\n\n\n\nend")).toBe("人工智能，（file）\n\nend");
});
