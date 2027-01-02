import { expect, test } from "nsh/test";
import type { MessagePart } from "./engine/types";
import { replyRows, shownParts } from "./reply-parts";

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

test("steps in one place that follow one another are one row, with the thoughts around them", () => {
  const step = (name: string): MessagePart => ({ type: "tool", callId: name, name, state: "output-available", input: {} });
  const parts = [thought("One"), step("folder_list"), thought("two"), step("folder_read"), thought("three"), text("Hello"), step("folder_read"), step("run_command"), step("folder_read")];
  expect(replyRows(shownParts(parts)).map(({ index, work }) => work ? work.map((item) => item.index) : index)).toEqual([[0, 1, 2, 3, 4], 5, [6], [7], [8]]);
  // A tool of another app, in a chat that was taken over, is a row of its own.
  expect(replyRows(shownParts([thought("One"), step("read_chart"), thought("two"), step("write_file"), step("no_tool")])).map(({ index, work }) => work ? work.map((item) => item.index) : index)).toEqual([0, 1, [2, 3], 4]);
});
