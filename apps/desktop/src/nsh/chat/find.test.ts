import { TextView } from "nsh/base";
import { expect, test } from "nsh/test";
import type { Message } from "./engine/types";
import { findMatches } from "./find";
import { asDocument } from "./markdown-document";

const user = (id: string, text: string): Message => ({ role: "user", id, parentId: null, createdAt: 1, parts: [{ type: "text", text }] });
const reply = (id: string, text: string): Message => ({
  role: "assistant", id, parentId: null, createdAt: 1, model: "m", status: "done", parts: [{ type: "reasoning", text: "rise", ms: 1 }, { type: "text", text }], responses: [],
  run: { id: "", cursor: 0, at: 0, state: "over" },
});
const found = (messages: Message[], query: string) => findMatches(messages, query).map(({ messageId, place, range: { start, end } }) => [messageId, place, start, end]);

test("finds what is shown, not how it is written", () => {
  const messages = [user("q", "> Rise time?\n\nWhy no RISE"), reply("a", "The **bulk** rise\nis slow.\n\n| Rise | 1+1 |\n| --- | --- |\n| İ rise | x |")];
  expect(found(messages, "rise").map(([id, place]) => [id, place])).toEqual([["q", 0], ["q", 1], ["a", 1], ["a", 1], ["a", 1]]);
  expect(found(messages, "bulk rise is")).toHaveLength(1);
  expect([found(messages, "**").length, found(messages, "1+1").length, found(messages, " ").length]).toEqual([0, 1, 0]);
  const { range } = findMatches(messages, "slow")[0]!;
  expect(TextView.plainText(TextView.parse("The **bulk** rise\nis slow.")).slice(range.start, range.end)).toBe("slow");
});

test("a sent message keeps its places in the view that marks them", () => {
  const text = "one\n\n  two *three*\nfour";
  expect(TextView.plainText(asDocument(text))).toBe(text);
});
