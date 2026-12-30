import { expect, test } from "nsh/test";
import type { AssistantMessage, Message } from "../engine/types";
import { fileName, hasScripts, itemsOf, needsOthers, versionsOfItem } from "./find";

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
  expect(kinds(`## A\n${"word ".repeat(300)}\n## B\n${"word ".repeat(300)}\n## C\nend`)).toEqual(["document"]);
  expect(itemsOf(reply("a", page("x"), "streaming"))).toEqual([]);
  expect(itemsOf(reply("a", page("Tip &amp; tax")))[0]!.title).toBe("Tip & tax");
  expect(itemsOf(reply("a", "1. First\n   ```mermaid\n   graph TD\n     A-->B\n   ```"))[0]!.source).toBe("graph TD\n  A-->B");
});

test("the versions of a page are those of the same title, or the only page of each reply", () => {
  const messages = [reply("1", page("Tip")), reply("2", "no page"), reply("3", page("Tip and tax")), reply("4", `${page("Other")}\n${page("Tip")}`)];
  const versions = (id: number, place = 0) => versionsOfItem(messages, itemsOf(messages[id]!)[place]!).map(({ messageId, place }) => `${messageId}.${place}`);
  expect(versions(0)).toEqual(["1.0", "3.0", "4.1"]);
  expect(versions(3, 0)).toEqual(["4.0"]);
  expect(versions(3, 1)).toEqual(["1.0", "4.1"]);
});

test("a page says whether it has scripts and needs others", () => {
  expect([hasScripts("<p>on time = 3</p>"), hasScripts('<button onclick="a()">'), hasScripts("<script>1</script>")]).toEqual([false, true, true]);
  for (const text of ['<script src="https://cdn.example/x.js">', "<link rel=stylesheet href='//cdn.example/x.css'>", "a{background:url(https://x.example/a.png)}", 'import a from "https://esm.example/a"', 'fetch("https://api.example/")']) expect([text, needsOthers(text)]).toEqual([text, true]);
  for (const text of ['<a href="https://example.com/">', '<svg xmlns="http://www.w3.org/2000/svg">', '<img src="data:image/png;base64,AA//BB">', "// a comment"]) expect([text, needsOthers(text)]).toEqual([text, false]);
});

test("a title becomes a name that every system takes", () => {
  const item = { messageId: "a", place: 0, source: "", kind: "page" as const };
  expect(fileName({ ...item, title: "../Tip: 10/20?" }, "Page")).toBe("Tip 10 20.html");
  expect(fileName(item, "网页")).toBe("网页.html");
});
