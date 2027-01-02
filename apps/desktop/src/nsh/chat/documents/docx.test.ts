import { expect, test } from "nsh/test";
import { TextView } from "nsh/base";
import { toDocx } from "./docx";
import { readOffice } from "./office";
import { openZip } from "./zip";

const text = async (markdown: string) => (await readOffice(toDocx(TextView.parse(markdown)), "docx", new AbortController().signal)).pieces[0];

test("a document is the same words as a Word file", async () => {
  expect(await text("# 给房东的信\n\nA **bold** <&\" word and [a link](https://x.test/?a=1&b=2).\n\n- one\n  1. two\n\n| A | B |\n|---|--:|\n| 1 | 2 |\n\n```\na\n\tb\n```\n\n> quote")).toBe("给房东的信\nA bold <&\" word and a link.\none\ntwo\nA\tB\n1\t2\n\na\n\tb\nquote");
});

test("nothing in it is loaded, runs, or tells who wrote it", async () => {
  const zip = openZip(toDocx(TextView.parse("![secret](https://x.test/a.png)\n\n[go](javascript:alert(1)) [file](file:///etc/passwd)\n\na\u0000\u0008\ufffeb")), 1e7);
  const parts = await Promise.all(zip.names.map(async (name) => new TextDecoder().decode(await zip.read(name))));
  const all = parts.join("\n");
  expect(all).not.toMatch(/javascript:|file:\/\/|<w:drawing|<w:pict|docProps|macro|attachedTemplate|[\u0000-\u0008\ufffe]/);
  // The only thing that leads out is the link that a press opens.
  expect(all.match(/Target="https?:[^"]*" TargetMode="\w+"/g)).toEqual(['Target="https://x.test/a.png" TargetMode="External"']);
  expect(all.match(/relationships\/image/g)).toBe(null);
});

test("headings and code that begin an item of a list have its number", async () => {
  const zip = openZip(toDocx(TextView.parse("3. # Alpha\n4. # Beta\n5. ```\n   x\n   ```")), 1e7);
  const document = new TextDecoder().decode(await zip.read("word/document.xml"));
  const number = '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr>';
  expect(document.split(number).length - 1).toBe(3);
  expect(document.split(`<w:pStyle w:val="Heading1"/>${number}`).length - 1).toBe(2);
  expect(document).toContain(`${number}<w:shd `);
  expect(new TextDecoder().decode(await zip.read("word/numbering.xml"))).toContain('<w:startOverride w:val="3"/>');
});

test("Word has editable equations inline and on their own, with the source for unsupported TeX", async () => {
  const zip = openZip(toDocx(TextView.parse("Use $x_1$ and $\\unknown{a}$ here.\n\n$$\nS = a \\times b\n$$")), 1e7);
  const xml = new TextDecoder().decode(await zip.read("word/document.xml"));
  expect(xml).toContain("<m:sSub>");
  expect(xml).toContain("<m:oMathPara");
  expect(xml).toContain("×");
  expect(xml).toContain("\\unknown{a}");
  expect(xml).not.toContain("\\times");
});
