import { expect, test } from "nsh/test";
import { zip } from "../documents/zip-fixture";
import { utf8 } from "../service/bytes";
import { sourceOf } from "../attachments";
import { attachmentsOf } from "../engine/tree";
import { pack, unpack } from "../share/copy";
import { beginning, contentOf, fileOf, givenItem, MOST_COLUMNS, MOST_ROWS, readTable } from "./file";
import { shortName } from "./name";
import { saveItem } from "./save";

const read = (name: string, content: string | Uint8Array) => contentOf({ name }, typeof content === "string" ? utf8(content) : content, new AbortController().signal);
const rows = (text: string) => readTable(text).rows;

test("a file shows as what it is, not as what its name says", async () => {
  expect(await read("notes.py", "x = 1")).toMatchObject({ type: "text", text: "x = 1", language: "py", cut: false });
  expect(await read("Dockerfile", "FROM scratch")).toMatchObject({ type: "text", language: "dockerfile" });
  expect(await read("page.HTML", "<p>x")).toMatchObject({ type: "page", text: "<p>x" });
  expect(await read("plan.md", "# x")).toMatchObject({ type: "document" });
  expect(await read("logo.svg", "<svg/>")).toMatchObject({ type: "drawing" });
  expect(await read("picture.png", "%PDF-1.7 x")).toMatchObject({ type: "pdf" });
  expect(await read("about-pdfs.md", "A PDF begins with %PDF-")).toMatchObject({ type: "document" });
  // Names of things that every object has are no endings.
  expect(await read("a.constructor", "x")).toMatchObject({ type: "text", language: undefined });
  expect(await read("program", new Uint8Array([0x7f, 0x45, 0, 1]))).toEqual({ type: "none", why: "unknown" });
  expect(await read("fake.docx", "no zip")).toEqual({ type: "none", why: "damaged" });
  expect(await read("old.docx", new Uint8Array([0xd0, 0xcf, 0x11]))).toEqual({ type: "none", why: "password" });
  expect(await read("empty.txt", " \n")).toEqual({ type: "none", why: "empty" });
  expect(await read("huge.bin", new Uint8Array(10 * 1024 * 1024 + 1))).toEqual({ type: "none", why: "large" });
  // Too long for the frame: as text.
  expect(await read("long.svg", `<svg>${"<g/>".repeat(50_000)}</svg>`)).toMatchObject({ type: "text", language: "svg", cut: true });
});

test("a picture that says it is enormous is not opened", async () => {
  const head = new Uint8Array(33);
  head.set([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(head.buffer).setUint32(16, 100_000);
  new DataView(head.buffer).setUint32(20, 100_000);
  expect(["large", "damaged"]).toContain((await read("bomb.png", head) as { why: string }).why);
});

test("the cells of a table stay in their places", () => {
  expect(rows('a,b,c\r\n1,"x, ""y""\nz",3\n\n,,4')).toEqual([["a", "b", "c"], ["1", 'x, "y" z', "3"], ["", "", "4"]]);
  expect(rows("a;b\n1,5;2")).toEqual([["a", "b"], ["1,5", "2"]]);
  expect(rows('a,b\n"never ends, 1\n2')).toEqual([["a", "b"], ["never ends, 1 2"]]);
  expect(rows("")).toEqual([]);
});

test("what is left out of a cell is said, and spaces before it count for nothing", () => {
  expect(readTable(`a\n"${" ".repeat(1000)}PAY 1200"`)).toEqual({ rows: [["a"], ["PAY 1200"]], cut: false });
  const long = readTable(`a\n${"x".repeat(501)}`);
  expect([long.rows[1]![0]!.length, long.cut]).toEqual([501, true]);
});

test("a table made to hang the app ends at its limits", async () => {
  const many = readTable("1,2\n".repeat(400_000));
  expect([many.rows.length, many.cut]).toEqual([MOST_ROWS, true]);
  const wide = readTable(",".repeat(1_000_000));
  expect([wide.rows[0]!.length, wide.cut]).toEqual([MOST_COLUMNS, true]);
  // NSH's engine ends a call that takes two seconds.
  for (const text of ['"'.repeat(2_000_000), '""'.repeat(1_000_000), '","'.repeat(600_000), "\n".repeat(2_000_000), " \n".repeat(1_000_000), "a,".repeat(1_000_000), `"${"x".repeat(5_000_000)}`, "x".repeat(5_000_000)]) {
    const start = Date.now();
    readTable(text);
    expect(Date.now() - start).toBeLessThan(2000);
    // The time of a call counts up to here.
    await new Promise((resolve) => setTimeout(resolve));
  }
});

test("a workbook shows its values where they are", async () => {
  const sheet = '<worksheet><sheetData><row><c r="B1" t="inlineStr"><is><t>Amount</t></is></c></row><row><c r="A2" t="inlineStr"><is><t>Paint</t></is></c><c r="B2"><f>1+1</f><v>2</v></c></row></sheetData></worksheet>';
  const book = zip({
    "xl/workbook.xml": '<workbook><sheets><sheet name="Costs" r:id="a"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="a" Type="x/worksheet" Target="worksheets/1.xml"/></Relationships>', "xl/worksheets/1.xml": sheet,
  });
  const found = await read("costs.xlsx", book);
  expect(found).toMatchObject({ type: "table", tables: [{ name: "Costs", cut: false }] });
  // Without a cell before it, the first title would stand over the wrong column.
  expect(found.type === "table" && found.tables[0]!.rows).toEqual([["", "Amount"], ["Paint", "2"]]);
});

test("of a long text the beginning shows, up to the end of a line", () => {
  expect(beginning("one\ntwo")).toEqual({ text: "one\ntwo", cut: false });
  const lines = beginning("line\n".repeat(20_000));
  expect([lines.text.split("\n").length, lines.cut]).toEqual([5000, true]);
  expect(beginning("😀".repeat(200_000)).text.endsWith("😀")).toBe(true);
});

test("an attachment is the file itself only if the chat has all of it", async () => {
  const part = { type: "file", id: "a", mediaType: "text/plain", text: "ä,b" } as const;
  expect(fileOf("m", { ...part, name: "a.csv", size: 4 }).extract).toBe(undefined);
  const pdf = fileOf("m", { ...part, name: "a.pdf", size: 90_000, extent: { unit: "page", read: 2, of: 5 } });
  expect(pdf.extract).toBe("Only pages 1–2 of 5");
  expect(await contentOf(pdf, await pdf.load(), new AbortController().signal)).toMatchObject({ type: "text", text: "ä,b" });
});

test("text that another app read of a document is never saved as the document", () => {
  const part = { type: "file", id: "a", text: "Invoice", size: 7 } as const;
  for (const [name, mediaType] of [["invoice.pdf", "text/plain"], ["invoice", "application/pdf"], ["a.DOCX", ""]] as const) expect(fileOf("m", { ...part, name, mediaType }).extract).toBe("");
  expect(fileOf("m", { ...part, name: "a.txt", mediaType: "text/plain", extent: { unit: "percent", read: 100, of: 100 } }).extract).toBe("7 B");
  expect(fileOf("m", { ...part, name: "a.txt", mediaType: "text/plain" }).extract).toBe(undefined);
});

test("a name cannot pass for another kind of file, wherever it comes from", async () => {
  const name = "invoice\u202efdp.html", clean = "invoice_fdp.html";
  const part = { type: "file", id: "a", name, mediaType: "text/html", text: "x", size: 1 } as const;
  expect(attachmentsOf({ role: "user", id: "m", parentId: null, createdAt: 0, parts: [part] })[0]!.name).toBe(clean);
  expect(sourceOf(new File(["x"], name)).name).toBe(clean);
  expect(givenItem("m", { name, blob: "b", size: 1 }, async () => new Uint8Array()).name).toBe(clean);
  const shared = pack({ title: "", sharedAt: 1, expiresAt: 2, messages: [{ role: "user", text: "", attachments: [{ type: "file", name, text: "x" }], sources: [] }] });
  expect(unpack(shared).messages[0]!.attachments[0]).toMatchObject({ name: clean });
});

test("a file is saved as it is, and a page with scripts with a warning", async () => {
  const saved: [string, string | Uint8Array][] = [];
  const save = (name: string, content: string | Uint8Array) => { saved.push([name, content]); return true; };
  const page = utf8("<script>x</script>ä\r\n");
  expect(await saveItem({ name: "a.html", load: async () => page }, save)).toBe(true);
  expect([saved[0]![0].endsWith(".html"), saved[0]![1]]).toEqual([true, page]);
  expect(await saveItem({ name: "a.html", load: async () => { throw new Error("gone"); } }, save)).toBe(false);
  expect(saved.length).toBe(1);
});

test("a long name is cut in its middle", () => {
  expect(shortName("short.pdf", 26)).toBe("short.pdf");
  const long = shortName("sales-report-january-to-june-2026.pdf", 26);
  expect(long).toBe("sales-report-janu…2026.pdf");
  // Chinese letters take the room of two.
  expect(shortName("二〇二六年上半年销售情况报告最终版.pdf", 26)).toBe("二〇二六年上半年…终版.pdf");
});
