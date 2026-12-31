import { expect, test } from "nsh/test";
import type { AssistantMessage, Message } from "../engine/types";
import { fileName, hasScripts, itemInPlaceOf, itemsOf, needsOthers, tooLarge, versionsOfItem } from "./find";

const reply = (id: string, text: string, status: AssistantMessage["status"] = "done"): Message => ({
  role: "assistant", id, parentId: null, createdAt: 0, model: "m", status, responses: [], run: { id, cursor: 0, at: 0, state: "over" }, parts: [{ type: "text", text }],
});
const page = (title: string, body = "") => `\`\`\`html\n<!DOCTYPE html>\n<html><head><title>${title}</title></head><body>${body}</body></html>\n\`\`\``;

test("whole pages, drawings, diagrams and documents can be opened, pieces and other code cannot", () => {
  const kinds = (text: string) => itemsOf(reply("a", text)).map(({ kind }) => kind);
  expect(kinds(`Here:\n\n${page("Tip &amp; tax")}\n\nand\n\n\`\`\`svg\n<svg viewBox="0 0 1 1"><path/></svg>\n\`\`\``)).toEqual(["page", "drawing"]);
  expect(kinds("1. First\n   ```mermaid\n   graph TD\n     A-->B\n   ```")).toEqual(["diagram"]);
  expect(kinds("```html\n<div>a piece</div>\n```\n```js\nconst page = '<html></html>';\n```")).toEqual([]);
  expect(kinds("````markdown\n# Plan\n\n" + "- step\n".repeat(9) + "```js\n1\n```\n````")).toEqual(["document"]);
  expect(kinds("```html\n<!doctype html><html><body>cut off")).toEqual([]);
  expect(kinds("```\n<?xml version='1.0'?>\n<!-- a -->\n<!-- b --><!DOCTYPE svg PUBLIC 'x'>\n<svg ><path/></svg>\n```")).toEqual(["drawing"]);
  expect(kinds(`## A\n${"word ".repeat(300)}\n## B\n${"word ".repeat(300)}\n## C\nend`)).toEqual(["document"]);
  expect(itemsOf(reply("a", page("x"), "streaming"))).toEqual([]);
  expect(itemsOf(reply("a", page("Tip &amp; tax")))[0]!.title).toBe("Tip & tax");
  const title = (language: string, text: string) => itemsOf(reply("a", `\`\`\`${language}\n${text}\n\`\`\``))[0]!.title;
  expect(title("mermaid", "---\ntitle: The post\n---\ngraph TD")).toBe("The post");
  expect(title("md", "\n## The *plan* ##\n" + "- step\n".repeat(9))).toBe("The plan");
  expect(title("html", "<html><title lang=en>a\u202Eb\nc</title></html>")).toBe("ab c");
  expect(itemsOf(reply("a", "1. First\n   ```mermaid\n   graph TD\n     A-->B\n   ```"))[0]!.source).toBe("graph TD\n  A-->B");
});

test("pages, documents and long diagrams have their card in place of the code, short diagrams and whole replies below it", () => {
  const diagram = (lines: number) => `graph TD\n${"  A-->B\n".repeat(lines)}  B-->C`;
  const instead = (language: string, code: string) => itemInPlaceOf(reply("a", `Here:\n\n\`\`\`${language}\n${code}\n\`\`\``), code)?.kind;
  expect([instead("mermaid", diagram(3)), instead("mermaid", diagram(60)), instead("md", `# Plan\n${"- step\n".repeat(9)}`), instead("js", "1")]).toEqual([undefined, "diagram", "document", undefined]);
  const inList = reply("a", "1. First\n   ```html\n   <html>\n     <p>a</p>\n   </html>\n   ```");
  expect(itemInPlaceOf(inList, "<html>\n  <p>a</p>\n</html>")?.kind).toBe("page");
  // This closes no block, so the page goes on.
  expect(itemsOf(reply("a", "```html\n<html>\n- ```\n</html>\n```"))[0]!.source).toBe("<html>\n- ```\n</html>");
  // A reply that was stopped in the middle of its last block.
  expect(itemsOf(reply("a", "```mermaid\ngraph TD\n```\n\n```mermaid\ngraph TD\n  A--"))).toHaveLength(1);
  const long = `## A\n${"word ".repeat(300)}\n## B\n${"word ".repeat(300)}\n## C\nend`;
  expect(itemInPlaceOf(reply("a", long), long)).toBe(undefined);
});

test("the versions of a page are those of the same title, or the only page of each reply", () => {
  const messages = [reply("1", page("Tip")), reply("2", "no page"), reply("3", page("Tip and tax")), reply("4", `${page("Other")}\n${page("Tip")}`)];
  const versions = (id: number, place = 0) => versionsOfItem(messages, itemsOf(messages[id]!)[place]!).map(({ messageId, place }) => `${messageId}.${place}`);
  expect(versions(0)).toEqual(["1.0", "3.0", "4.1"]);
  expect(versions(3, 0)).toEqual(["4.0"]);
  expect(versions(3, 1)).toEqual(["1.0", "4.1"]);
});

test("a page says whether it has scripts and needs others", () => {
  expect([hasScripts("<p>on time = 3</p>"), hasScripts('<button onclick="a()">'), hasScripts("<script>1</script>"), hasScripts('<p title="a > b" onclick=a()>')]).toEqual([false, true, true, true]);
  for (const text of ['<script src="https://cdn.example/x.js">', "<link rel=stylesheet href='//cdn.example/x.css'>", "a{background:url(https://x.example/a.png)}", 'import a from "https://esm.example/a"', 'fetch("https://api.example/")']) expect([text, needsOthers(text)]).toEqual([text, true]);
  for (const text of ['<a href="https://example.com/">', '<svg xmlns="http://www.w3.org/2000/svg">', '<img src="data:image/png;base64,AA//BB">', "// a comment"]) expect([text, needsOthers(text)]).toEqual([text, false]);
});

test("hostile text takes no longer than its length", async () => {
  // Each is what makes a pattern that goes back start over again and again.
  for (const [before, piece] of [
    ["", "<!---->"], ["", "<!-- "], ["", "<?xml"], ["", "<!doctype svg "], ["<html>", "<title"], ["<html>", "<title>"], ["", "<a "], ["", "<a='"], ["<a", " onx"], ["<a on", " "], ["<a src=", " "],
    ["", " src="], ["", "url("], ["url(", " "], ["@import", " "], ["fetch(", " "], ["from", " "], ["", "from "], ["", "<link href="], ["---\n", "title: "], ["---\n", "title:\n"], ["#", " "], ["#", "\n"], ["# a", " #"], ["", "# "],
    ["", "-  "], ["", "1.  "], ["-", " "], ["", "1"], ["", "`"], ["", "&amp"], ["", "."],
  ] as const) {
    const text = `${before}${piece.repeat(100_000 / piece.length)}${/^(-|1)/.test(before + piece) ? "x```" : ""}`;
    const replies = ["html", "mermaid", "md"].flatMap((language) => ["", "</html>", "</svg>"].map((end) => `\`\`\`${language}\n${text}${end}\n\`\`\``));
    for (const read of [hasScripts, needsOthers, ...[text, ...replies].map((written) => () => itemsOf(reply("a", written)).map((item) => fileName(item, "x")))]) {
      read(text);
      // The test's engine stops whatever takes two seconds without a pause.
      await new Promise((resolve) => setTimeout(resolve));
    }
  }
});

test("what is too large to draw is offered as source", () => {
  const item = { messageId: "a", place: 0, kind: "diagram" as const, source: "graph TD\n" };
  expect([tooLarge(item), tooLarge({ ...item, source: "a-->b\n".repeat(2000) })]).toEqual([false, true]);
});

test("a title becomes a name that every system takes", () => {
  const item = { messageId: "a", place: 0, source: "", kind: "page" as const };
  expect(fileName({ ...item, title: "../Tip: 10/20?" }, "Page")).toBe("Tip 10 20.html");
  expect(fileName(item, "网页")).toBe("网页.html");
});
