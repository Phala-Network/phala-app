import { type TextViewTable, TextView } from "nsh/base";
import { expect, test } from "nsh/test";
import { toCsv, toHtml, toTsv } from "./formats";

const html = (markdown: string) => toHtml(TextView.parse(markdown));
const table = (markdown: string) => TextView.parse(markdown).blocks[0] as unknown as TextViewTable;

test("a reply keeps its formatting as HTML", () => {
  expect(html("## Plan\n\nBake **well** at `220 °C`, see [here](https://example.com/?a=1&b=2).")).toBe(
    '<h2>Plan</h2><p>Bake <b>well</b> at <code style="font-family:Consolas,Menlo,monospace">220 °C</code>, see <a href="https://example.com/?a=1&amp;b=2">here</a>.</p>');
  expect(html("3. one\n4. two\n   - [x] done")).toBe('<ol start="3"><li>one</li><li>two<ul><li>☑ done</li></ul></li></ol>');
  expect(html("```js\nif (a < b) {\n  c();\n}\n```").includes("if (a &lt; b) {\n  c();\n}</pre>")).toBe(true);
});

test("pasting a reply loads nothing and runs nothing", () => {
  const pasted = html("![secret](https://evil.example/x.png?q=1) [run](javascript:alert(1)) <img src=x onerror=alert(1)> `<script>`");
  expect([/<img|<script|javascript:|onerror=/i.test(pasted), pasted.includes('<a href="https://evil.example/x.png?q=1">secret</a>')]).toEqual([false, true]);
});

test("a table goes to spreadsheets cell by cell, and never as a formula", () => {
  const cells = table('| Name | Change |\n| --- | ---: |\n| **Rye**, dark | -5% |\n| 12" pan | =1+1 |\n| 面包 | -x |');
  expect(toTsv(cells)).toBe('Name\tChange\nRye, dark\t-5%\n12" pan\t=1+1\n面包\t-x');
  expect(toCsv(cells)).toBe('\ufeffName,Change\r\n"Rye, dark",-5%\r\n"12"" pan",\'=1+1\r\n面包,\'-x\r\n');
});
