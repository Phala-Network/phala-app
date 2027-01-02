import { expect, test } from "nsh/test";
import { contextOf } from "../engine/wire";
import { fit, sizeOf, tidy } from "./document";
import { type OfficeKind, readOffice, readSheets } from "./office";
import { fromBase64 } from "../service/bytes";
import { OPENPYXL } from "./openpyxl-fixture";
import { zip } from "./zip-fixture";

const encode = (text: string) => new TextEncoder().encode(text);

const open = (file: Uint8Array, kind: OfficeKind) => readOffice(file, kind, new AbortController().signal);
const trouble = async (file: Uint8Array, kind: OfficeKind) => {
  // Each file gets a turn of its own. Else the engine counts many together, with the making of them, as one call that takes too long.
  await new Promise((resolve) => setTimeout(resolve));
  return open(file, kind).then(() => "read", (error: { trouble?: string }) => error.trouble);
};
/** As `trouble`, for a file made to be slow. Work that gives turns is never too long for the engine, so the whole time counts: about a second, and a few on a slow build machine. */
const inTime = async (file: Uint8Array, kind: OfficeKind) => {
  const started = Date.now();
  const result = await trouble(file, kind);
  expect(Date.now() - started < 7000).toBe(true);
  return result;
};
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

test("numeric XML references never leave an unpaired surrogate in the extracted text", async () => {
  const { pieces } = await open(zip({
    "word/document.xml": "<w:p><w:t>a&#xD800;b&#57343;c&#x1F986;</w:t></w:p>",
  }), "docx");
  expect(pieces).toEqual(["a\ufffdb\ufffdc🦆"]);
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
  expect(pieces[0]).toBe(`[Sheet: Costs]\nServer\t\t2026-12-30 12:00:00\t30\n\tTRUE\ttwo lines\t[column XFD] 1`);
  expect(pieces[1]!.startsWith("[Sheet: Old (hidden)]")).toBe(true);
});

/** A workbook of one sheet: its rows, and what else the file says. */
const book = (rows: string, { strings = "", styles = "", about = "" } = {}) => zip({
  "xl/workbook.xml": `<workbook>${about}<sheets><sheet name="S" r:id="r0"/></sheets></workbook>`,
  "xl/_rels/workbook.xml.rels": relationships(["worksheet", "worksheets/sheet1.xml"], ["sharedStrings", "sharedStrings.xml"], ["styles", "styles.xml"]),
  "xl/sharedStrings.xml": `<sst>${strings}</sst>`, "xl/styles.xml": styles, "xl/worksheets/sheet1.xml": rows,
});
/** What a model reads of it, and what the user sees. */
const both = async (file: Uint8Array, rows = 5000) => ({ text: (await open(file, "xlsx")).pieces[0]!, sheet: (await readSheets(file, new AbortController().signal, { rows }))[0]! });
const word = (at: string, text: string) => `<c r="${at}" t="str"><v>${text}</v></c>`;

test("an amount stands under its own title, however far to the right, and one without a place says where it is", async () => {
  const { text, sheet } = await both(book(`<row>${word("BM1", "Paid")}${word("BN1", "Owed")}</row><row><c r="BN2"><v>1200</v></c><c r="XFD3"><v>77</v></c></row>`));
  const [titles, amounts] = text.split("\n").slice(1).map((line) => line.split("\t"));
  expect([titles!.indexOf("Paid"), titles!.indexOf("Owed"), amounts!.indexOf("1200"), amounts!.at(-1)]).toEqual([64, 65, 65, "[column XFD] 77"]);
  expect([sheet.rows[0]!.indexOf("Owed"), sheet.rows[1]!.indexOf("1200"), sheet.cut]).toEqual([65, 65, true]);
  // The empty corner of a table is a cell, too.
  expect((await both(book(`<row>${word("B1", "Amount")}</row><row>${word("A2", "Paint")}<c r="B2"><v>2</v></c></row>`))).text).toBe("[Sheet: S]\n\tAmount\nPaint\t2");
  // Written in another order, each is still in its place.
  expect((await both(book(`<row>${word("C1", "c")}${word("A1", "a")}</row>`))).sheet.rows).toEqual([["a", "", "c"]]);
});

test("for the model a formula without a saved result says so, and the user sees the result of a simple one", async () => {
  const { text, sheet } = await both(book('<row><c r="A1"><f>1+1</f></c><c r="B1"><f>A1*0</f><v>0</v></c><c r="C1" t="str"><f>""</f><v></v></c><c r="D1"><v>5</v></c></row>'));
  expect(text).toBe("[Sheet: S (formulas show their last saved result; a formula in brackets has no saved result)]\n[=1+1]\t0\t\t5");
  expect(sheet).toMatchObject({ rows: [["2", "0", "", "5"]], unsaved: false });
  // One that belongs to several cells, one that gives a day, and those below the last row that is read stay as they are.
  const styles = '<cellXfs><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs>';
  const special = book('<row r="3"><c r="A3"><v>5</v></c><c r="B3"><f t="shared" si="0">A3+1</f></c><c r="C3" s="1"><f>A3+1</f></c><c r="D3"><f>A3+1</f></c></row>', { styles });
  expect((await both(special)).sheet).toMatchObject({ rows: [["5", "[=A3+1]", "[=A3+1]", "6"]], unsaved: true });
  const long = book('<row r="1"><c r="A1"><f>SUM(A2:A3)</f></c></row><row r="2"><c r="A2"><v>1</v></c></row><row r="3"><c r="A3"><v>2</v></c></row>');
  expect((await both(long)).sheet.rows[0]).toEqual(["3"]);
  expect((await both(long, 2)).sheet).toMatchObject({ rows: [["[=SUM(A2:A3)]"], ["1"]], unsaved: true, cut: true });
});

test("a workbook from openpyxl has its formulas, and its title is no heading", async () => {
  const { text, sheet } = await both(fromBase64(OPENPYXL));
  expect(sheet.titles).toEqual(["Budget 2026"]);
  expect(sheet.rows).toEqual([["Item", "Amount", "From"], ["Paint", "120.5", "2026-12-30"], ["Work", "300", "12:00:00"], ["Total", "420.5"], ["241", "600"]]);
  expect(sheet.unsaved).toBe(false);
  expect(text.split("\n").slice(-2)).toEqual(["Total\t[=SUM(B3:B4)]", "[=B3*2]\t[=B4*2]"]);
  // A title beside something else, or one that is not merged, stays where it is.
  const merged = '<mergeCells><mergeCell ref="A1:B1"/></mergeCells>';
  expect((await both(book(`<row r="1">${word("A1", "Sales")}${word("C1", "Notes")}</row><row r="2">${word("A2", "x")}</row>${merged}`))).sheet.titles).toEqual([]);
  expect((await both(book(`<row r="1">${word("A1", "Name")}</row><row r="2">${word("A2", "x")}${word("B2", "y")}</row>`))).sheet.titles).toEqual([]);
});

test("days are those that a spreadsheet shows, from its first one on", async () => {
  const styles = '<numFmts><numFmt numFmtId="170" formatCode="[h]:mm"/><numFmt numFmtId="171" formatCode="hh:mm"/><numFmt numFmtId="172" formatCode="0.00;[Red]-0.00"/></numFmts><cellXfs><xf numFmtId="14"/><xf numFmtId="170"/><xf numFmtId="171"/><xf numFmtId="172"/><xf numFmtId="46"/></cellXfs>';
  const shown = async (style: number, value: number, about = "") => (await both(book(`<row><c r="A1" s="${style}"><v>${value}</v></c></row>`, { styles, about }))).sheet.rows[0]![0];
  expect(await Promise.all([1, 59, 60, 61, 46386].map((day) => shown(0, day)))).toEqual(["1900-01-01", "1900-02-28", "1900-02-29", "1900-03-01", "2026-12-30"]);
  const since1904 = '<workbookPr date1904="1"/>';
  expect([await shown(0, 0, since1904), await shown(0, 1, since1904)]).toEqual(["1904-01-01", "1904-01-02"]);
  // Hours that go on beyond a day are no date.
  expect([await shown(1, 1.5), await shown(4, 2), await shown(2, 0.75), await shown(2, 1.5), await shown(3, 12.5), await shown(0, -3)]).toEqual(["36:00:00", "48:00:00", "18:00:00", "12:00:00", "12.5", "-3"]);
});

test("unclosed brackets in a number format do not stall the spreadsheet reader", async () => {
  const styles = `<numFmt numFmtId="200" formatCode="${"[".repeat(320_000)}"/>`;
  expect(await inTime(book('<row><c><v>42</v></c></row>', { styles }), "xlsx")).toBe("read");
}, 10_000);

test("a long text that many cells share is read once", async () => {
  const rows = Array.from({ length: 750 }, (_, index) => `<row><c r="A${index + 1}" t="s"><v>0</v></c></row>`).join("");
  const file = book(rows, { strings: `<si><t>a${" ".repeat(1024 * 1024)}b</t></si>` });
  const started = Date.now();
  expect((await open(file, "xlsx")).pieces[0]!.split("\n").slice(0, 2)).toEqual(["[Sheet: S]", "a b"]);
  expect(Date.now() - started).toBeLessThan(1000);
  // More rows than are wanted are not even read.
  expect((await readSheets(file, new AbortController().signal, { rows: 20 }))[0]).toMatchObject({ cut: true, rows: { length: 20 } });
}, 20_000);

test("a file that claims or unpacks too much, or is broken, is refused", async () => {
  expect(await trouble(encode("not a zip file at all, only some words"), "docx")).toBe("damaged");
  expect(await trouble(zip({ "word/document.xml": "" }, 60_000), "docx")).toBe("unpacked");
  expect(await trouble(zip({ "word/document.xml": " ".repeat(65 * 1024 * 1024) }), "docx")).toBe("unpacked");
  expect(await trouble(Uint8Array.of(0xd0, 0xcf, 0x11, 0xe0), "xlsx")).toBe("password");
  expect(await trouble(zip({ "word/document.xml": "<w:p/>" }), "docx")).toBe("noText");
  // Nothing in it ends, so a careless pattern would look for each end through all of it.
  expect(await inTime(zip({ "word/document.xml": '<w:p a="'.repeat(500_000) + "<!--".repeat(500_000) }), "docx")).toBe("noText");
});

const SAMPLES: [OfficeKind, Record<string, string>][] = [
  ["docx", { "word/document.xml": '<w:document xmlns:w="w"><w:p><w:r><w:t>Hello &amp; you</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:t>a</w:t></w:p></w:tc><w:tc><w:p><w:t>b</w:t></w:p></w:tc></w:tr></w:tbl></w:document>', "word/footnotes.xml": "<w:p><w:t>note</w:t></w:p>" }],
  ["pptx", {
    "ppt/presentation.xml": '<p:sldIdLst><p:sldId id="256" r:id="r0"/></p:sldIdLst>', "ppt/_rels/presentation.xml.rels": relationships(["slide", "slides/slide1.xml"]),
    "ppt/slides/slide1.xml": "<a:p><a:t>Title</a:t></a:p>", "ppt/slides/_rels/slide1.xml.rels": relationships(["notesSlide", "../notesSlides/n.xml"]), "ppt/notesSlides/n.xml": "<a:p><a:t>Smile</a:t></a:p>",
  }],
  ["xlsx", {
    "xl/workbook.xml": '<sheets><sheet name="Costs" r:id="r0"/></sheets>', "xl/_rels/workbook.xml.rels": relationships(["worksheet", "worksheets/sheet1.xml"], ["sharedStrings", "sharedStrings.xml"], ["styles", "styles.xml"]),
    "xl/sharedStrings.xml": "<sst><si><t>Server</t></si></sst>", "xl/styles.xml": '<cellXfs><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs>',
    "xl/worksheets/sheet1.xml": '<row><c r="A1" t="s"><v>0</v></c><c r="C1" s="1"><v>46386.5</v></c></row>',
  }],
];
const REFUSALS = ["read", "damaged", "unpacked", "noText", "password", "tooSlow"];

test("cut and altered files are read or refused, and never hold up the app", async () => {
  // The same numbers on every run, so that a failure can be repeated.
  let seed = 1;
  const upTo = (limit: number) => (seed = seed * 48271 % 2147483647) % limit;
  const odd = ["<", ">", '"', "&", "/", "=", ":", "&#x110000;", "http://[", "\u0000", "-1", "99999999999", "<!--", "<w:t>", "</w:tc>"];
  const alter = (text: string) => {
    const at = upTo(text.length + 1);
    return text.slice(0, at) + [() => "", () => text.slice(at + 1 + upTo(20)), () => odd[upTo(odd.length)] + text.slice(at), () => text.slice(upTo(text.length + 1))][upTo(4)]!();
  };
  const seen = new Set<string>();
  let slowest = 0;
  for (const [kind, parts] of SAMPLES) {
    const whole = zip(parts);
    for (let round = 0; round < 400; round++) {
      let file: Uint8Array;
      if (round % 2) {
        const path = Object.keys(parts)[upTo(Object.keys(parts).length)]!;
        file = zip({ ...parts, [path]: alter(alter(parts[path]!)) });
      } else {
        file = whole.slice(0, round % 4 ? whole.length : upTo(whole.length));
        for (let change = upTo(4); change-- && file.length;) file[upTo(file.length)] = upTo(256);
      }
      const started = Date.now();
      const result = await trouble(file, kind) ?? "another error";
      slowest = Math.max(slowest, Date.now() - started);
      seen.add(result);
    }
  }
  expect([...seen].filter((result) => !REFUSALS.includes(result))).toEqual([]);
  expect(seen.has("read") && seen.has("damaged")).toBe(true);
  expect(slowest < 1000).toBe(true);
});

test("a file made to be slow takes no longer than its size asks for", async () => {
  const many = 400_000;
  const word = (xml: string) => zip({ "word/document.xml": xml });
  const slow: Record<string, Uint8Array> = {
    "a tag whose name does not end": word(`<${"a".repeat(many)}`),
    "a tag of many prefixes": word(`<${"a:".repeat(many)}`),
    "attributes that do not end": word(`<w:p ${'a="b" '.repeat(many)}`),
    "one row of many cells": word(`<w:tr>${"<w:tc><w:p><w:t>a</w:t></w:p></w:tc>".repeat(many / 4)}</w:tr>`),
    "spaces": word(`<w:t>${" ".repeat(many * 5)}a</w:t>`),
    "blank lines": word("<w:p/>".repeat(many)),
    "entities": word(`<w:t>${"&".repeat(many * 5)}</w:t>`),
  };
  for (const [name, file] of Object.entries(slow)) {
    const result = await inTime(file, "docx") ?? "another error";
    expect([name, REFUSALS.includes(result)]).toEqual([name, true]);
  }
});

test("reading stops when the file is removed, also inside a long part", async () => {
  const abort = new AbortController();
  const reading = readOffice(zip({ "word/document.xml": "<w:p><w:t>a</w:t></w:p>".repeat(300_000) }), "docx", abort.signal).then(() => "read", () => "stopped");
  setTimeout(() => abort.abort(), 20);
  expect(await reading).toBe("stopped");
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
