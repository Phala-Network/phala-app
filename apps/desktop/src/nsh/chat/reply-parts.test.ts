import { expect, test } from "nsh/test";
import type { MessagePart } from "./engine/types";
import { shownParts } from "./reply-parts";

const thought = (text: string, ms = 1): MessagePart => ({ type: "reasoning", text, ms });
const text = (words: string): MessagePart => ({ type: "text", text: words });

test("an empty line in the middle of thinking neither ends it nor begins an answer", () => {
  const first = thought("One");
  expect(shownParts([first])).toEqual([{ index: 0, part: first }]);
  expect(shownParts([first, text("\n")])).toEqual([{ index: 0, part: first }]);
  expect(shownParts([first, text("\n"), thought("two", 2), text("\n\nHello")])).toEqual([{ index: 0, part: thought("One\n\ntwo", 3) }, { index: 3, part: text("\n\nHello") }]);
  expect(shownParts([thought("\n\n"), text("Hello")])).toEqual([{ index: 1, part: text("Hello") }]);
});

test("thinking before and after an answer stays apart", () => {
  const parts = [thought("One"), text("Hello"), thought("two")];
  expect(shownParts(parts)).toEqual(parts.map((part, index) => ({ index, part })));
});

test("a later read of the requested page resolves only the earlier attempt with no valid page", () => {
  const address = "https://example.org/park";
  const missed: MessagePart = { type: "page", address: "", error: "notLinked" };
  const read: MessagePart = { type: "page", address, read: { url: address, title: "Park", text: "Open", n: 1 } };
  const failed: MessagePart = { type: "page", address, error: "unreachable" };
  const indices = (parts: MessagePart[], links = [address]) => shownParts(parts, links).map(({ index }) => index);
  expect(indices([missed, text("Checking"), read], [address + "#top"])).toEqual([1, 2]);
  expect(indices([missed, failed])).toEqual([0, 1]);
  expect(indices([failed, read, missed])).toEqual([0, 1, 2]);
  expect(indices([missed, read], ["https://example.org/other"])).toEqual([0, 1]);
  expect(indices([missed, read], [])).toEqual([0, 1]);
});
