import { expect, test } from "nsh/test";
import type { AssistantMessage, MessagePart } from "./engine/types";
import { replyRows, shownParts, workEnd } from "./reply-parts";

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

test("each kind of work between passages has one row with its thoughts", () => {
  const step = (name: string): MessagePart => ({ type: "tool", callId: name, name, state: "output-available", input: {} });
  const parts = [thought("One"), step("folder_list"), thought("two"), step("folder_read"), thought("three"), text("Hello"), step("folder_read"), step("run_command"), step("folder_read")];
  expect(replyRows(shownParts(parts)).map(({ index, work }) => work ? work.map((item) => item.index) : index)).toEqual([[0, 1, 2, 3, 4], 5, [6, 8], [7]]);
  // A tool of another app, in a chat that was taken over, is a row of its own.
  expect(replyRows(shownParts([thought("One"), step("read_chart"), thought("two"), step("write_file"), step("no_tool")])).map(({ index, work }) => work ? work.map((item) => item.index) : index)).toEqual([[0], 1, [2, 3], 4]);
});

test("how the work ended counts its last step, whatever came before it", () => {
  const step = (state: "input-available" | "output-available", output = {}, name = "run_command"): MessagePart => ({ type: "tool", callId: name, name, state, input: {}, output });
  const [done, failed, open] = [step("output-available", { exit: 0 }), step("output-available", { exit: 2 }), step("input-available")];
  const gave = step("output-available", { file: { blob: "b", name: "a.csv", size: 1 } }, "give_file");
  const end = (status: AssistantMessage["status"], parts: MessagePart[], state: AssistantMessage["run"]["state"] = "over") => workEnd({ status, parts, run: { id: "r", cursor: 0, state } as AssistantMessage["run"] })?.how;
  expect([end("done", [failed, done, text("Yes")]), end("done", [done, failed, text("No")]), end("done", [gave, failed, text("Here")])]).toEqual([undefined, "failed", "failed"]);
  expect([end("stopped", [done, open]), end("stopped", [done, thought("so")]), end("stopped", [done, text("It is")]), end("streaming", [done, open], "cancelling")]).toEqual(["stopped", "stopped", undefined, "stopped"]);
  expect([end("interrupted", [done, open]), end("streaming", [failed]), end("done", [text("Hi")])]).toEqual(["unfinished", undefined, undefined]);
});

test("many steps are put together in no time", () => {
  const parts = Array.from({ length: 20_000 }, (_, index): MessagePart => ({ type: "tool", callId: String(index), name: "run_command", state: "output-available", input: {} }));
  const started = Date.now();
  expect(replyRows(shownParts(parts))[0]!.work!.length).toBe(20_000);
  expect(Date.now() - started).toBeLessThan(300);
});

test("the saved step determines what changed and which document the line opens", () => {
  const step = { type: "tool", callId: "s", state: "output-available", input: {}, output: { text: "other" } } as const;
  for (const name of ["document_create", "document_read", "run_command"]) {
    const [shown] = shownParts([{ ...step, name }], { documentFor: () => ({ id: "letter", from: "earlier", step: "s" }), reply: "reply" });
    expect(shown?.part).toMatchObject({ name: "document_edit", output: { text: "letter" } });
  }
});

test("a reply shows only the last change per document, skipping re-reads and superseded errors", () => {
  const step = (name: string, id: string, error?: string): MessagePart => ({
    type: "tool", name, callId: crypto.randomUUID(), input: {}, state: error ? "output-error" : "output-available", output: { text: id }, error,
  });
  const parts = [
    step("document_edit", "Read again", "invalid"), step("document_read", ""), step("document_edit", "first"),
    step("document_create", "second"), step("document_write", "first"), text("Done"),
  ];
  expect(shownParts(parts).map(({ index }) => index)).toEqual([3, 4, 5]);
  expect(shownParts([step("document_edit", "first"), step("document_edit", "Retry", "invalid")]).map(({ index }) => index)).toEqual([1]);
});

test("cloud work continues around a document edit and page details keep their original indexes", () => {
  const step = (name: string): MessagePart => ({ type: "tool", name, callId: name, input: {}, state: "output-available" });
  const page: MessagePart = { type: "page", address: "https://example.com/" };
  const parts = [step("run_command"), step("document_edit"), step("write_file"), page, page, text("Done")];
  expect(replyRows(shownParts(parts)).map(({ index, work }) => work ? work.map((item) => item.index) : index)).toEqual([[0, 2], [1], [3, 4], 5]);
});

test("a later read of the requested page resolves only the earlier attempt with no valid page", () => {
  const address = "https://example.org/park";
  const missed: MessagePart = { type: "page", address: "", error: "notLinked" };
  const read: MessagePart = { type: "page", address, read: { url: address, title: "Park", text: "Open", n: 1 } };
  const failed: MessagePart = { type: "page", address, error: "unreachable" };
  const indices = (parts: MessagePart[], links = [address]) => shownParts(parts, { requested: links }).map(({ index }) => index);
  expect(indices([missed, text("Checking"), read], [address + "#top"])).toEqual([1, 2]);
  expect(indices([missed, failed])).toEqual([0, 1]);
  expect(indices([failed, read, missed])).toEqual([0, 1, 2]);
  expect(indices([missed, read], ["https://example.org/other"])).toEqual([0, 1]);
  expect(indices([missed, read], [])).toEqual([0, 1]);
});
