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

test("the saved step determines what changed and which document the line opens", () => {
  const step = { type: "tool", callId: "s", state: "output-available", input: {}, output: { text: "other" } } as const;
  for (const name of ["document_create", "document_read", "run_command"]) {
    const [shown] = shownParts([{ ...step, name }], () => ({ id: "letter", from: "earlier", step: "s" }), "reply");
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
