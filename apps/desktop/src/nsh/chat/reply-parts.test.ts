import { expect, test } from "nsh/test";
import type { MessagePart, ToolPart } from "./engine/types";
import { movedIn, movedOf, replyRows, shownParts } from "./reply-parts";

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

test("steps in a folder that follow one another are one row, with the thoughts between them", () => {
  const step = (name: string): MessagePart => ({ type: "tool", callId: name, name, state: "output-available", input: {} });
  const parts = [thought("One"), step("folder_list"), thought("two"), step("folder_read"), thought("three"), text("Hello"), step("folder_read"), step("run_command"), step("folder_read")];
  expect(replyRows(shownParts(parts)).map(({ index, work }) => work ? work.map((item) => item.index) : index)).toEqual([0, [1, 2, 3], 4, 5, [6], 7, [8]]);
});

test("what came of a plan is told of each file, and only what was verified counts as moved", () => {
  const [a, b, c] = ["a", "b", "c"].map((name) => ({ from: name, to: `out/${name}` }));
  const plan: ToolPart = { type: "tool", callId: "s", name: "folder_move", input: { folder: 0, moves: [a, b, c] }, state: "output-error", error: "refused" };
  const told = (text: string) => movedOf({ ...plan, output: { text } });
  expect(movedOf({ ...plan, state: "output-available", error: undefined, output: { text: "Moved." } })).toEqual({ moved: [a, b, c], unsure: [], refused: [] });
  expect(told("Could not verify the complete plan. Verified moves (numbered from 1): [1, 3]. Check the folder.")).toEqual({ moved: [a, c], unsure: [b], refused: [] });
  expect(told("Could not verify the complete plan. Verified moves (numbered from 1): []. Check the folder.").unsure).toEqual([a, b, c]);
  expect(told("Could not verify the file. Check the folder before trying again.").unsure).toEqual([a, b, c]);
  expect(told("Cannot move pair 2. Check both names.")).toEqual({ moved: [], unsure: [], refused: [a, b, c], cause: b });
  expect(movedOf({ ...plan, state: "input-available", error: undefined }).unsure).toEqual([a, b, c]);
  // Another app's tool, or a plan that the app refuses.
  expect(movedOf({ ...plan, input: { moves: [a, { from: "x" }] } }).refused).toEqual([]);
});

test("several plans are counted in files, each once", () => {
  const plan = (pairs: readonly string[], isMoved = true): ToolPart => ({
    type: "tool", callId: pairs.join(), name: "folder_move", input: { folder: 0, moves: pairs.map((pair) => ({ from: pair[0], to: pair[1] })) },
    ...isMoved ? { state: "output-available", output: { text: "Moved." } } : { state: "output-error", error: "refused", output: { text: "Denied. Do not retry." } },
  });
  // Swapped through a third name.
  expect(movedIn([plan(["at"]), plan(["ba", "tb"])])).toEqual({ moved: 2, unsure: 0, stays: 0, refused: [], missed: 0 });
  const half = plan(["ax", "by"], false);
  expect(movedIn([half, plan(["ax"])])).toEqual({ moved: 1, unsure: 0, stays: 1, refused: [half], missed: 0 });
  expect(movedIn([half, plan(["ax", "bz"])])).toEqual({ moved: 2, unsure: 0, stays: 0, refused: [], missed: 1 });
});
