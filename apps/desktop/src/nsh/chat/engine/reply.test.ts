import { expect, test } from "nsh/test";
import { applyEvent } from "./reply";
import type { AssistantMessage } from "./types";

test("writing a document shows progress without giving the app a step to apply", () => {
  const reply: AssistantMessage = {
    id: "reply", role: "assistant", parentId: "question", createdAt: 1, model: "model", status: "streaming",
    run: { id: "run", cursor: 1, at: 2, state: "open" }, responses: [], parts: [{ type: "reasoning", text: "Draft a letter.", ms: 1 }],
  };
  const writing = applyEvent(reply, { cursor: 2, at: 3, event: { type: "document_writing" } });
  expect(writing.run.writingDocument).toBe(true);
  expect(writing.parts).toEqual(reply.parts);
  const ready = applyEvent(writing, { cursor: 3, at: 4, event: { type: "tool", name: "document_create", call_id: "draft", input: {} } });
  expect(ready.run.writingDocument).toBe(undefined);
  expect(ready.parts.at(-1)?.type).toBe("tool");
  expect(applyEvent(writing, { cursor: 3, at: 4, event: { type: "end", state: "stopped" } }).run.writingDocument).toBe(undefined);
});
