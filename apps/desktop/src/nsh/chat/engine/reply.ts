// How the events of a run become a reply. No state of its own: the same events
// give the same reply, here and at the service.
import type { AssistantMessage, Conversation, MessagePart, Receipt, ReplyResponse, ReplyStatus, RunEvent, Verification } from "./types";

export function changeReply(conversation: Conversation, replyId: string, update: (reply: AssistantMessage) => AssistantMessage): Conversation {
  return {
    ...conversation,
    messages: conversation.messages.map((message) => message.id === replyId && message.role === "assistant" ? update(message) : message),
    compactions: conversation.compactions?.map((compaction) => compaction.id === replyId ? update(compaction) : compaction),
  };
}

/** A reply as a new run finds it: a new one, or an earlier one that goes on. */
export function beginRun(reply: AssistantMessage, run: { id: string; startedAt: number }): AssistantMessage {
  return {
    ...reply, status: "streaming", truncated: undefined, finishReason: undefined, error: undefined, unsavedFiles: undefined, verification: undefined,
    responses: [...reply.responses, { runId: run.id, model: reply.model }],
    run: { id: run.id, cursor: 0, at: run.startedAt, state: "open" },
  };
}

/** An event the reply already holds changes nothing, and one of an unknown kind only counts. */
export function applyEvent(reply: AssistantMessage, { cursor, at, event }: RunEvent): AssistantMessage {
  const { run } = reply;
  if (run.state !== "open" || cursor <= run.cursor) return reply;
  const next = { ...reply, run: { id: run.id, state: run.state, cursor, at } };
  switch (event.type) {
    case "document_writing":
      return { ...next, run: { ...next.run, writingDocument: true } };
    case "snapshot":
      return { ...next, parts: event.parts, responses: [...reply.responses.filter(({ runId }) => runId !== run.id), ...event.responses] };
    case "text": {
      const last = reply.parts.at(-1);
      return { ...next, parts: last?.type === "text"
        ? replaceLast(reply.parts, { ...last, text: last.text + event.text })
        : [...reply.parts, { type: "text", text: event.text }] };
    }
    case "reasoning": {
      const last = reply.parts.at(-1);
      // The clocks of two machines may meet here, when the answer to the start was lost.
      const ms = Math.max(0, at - run.at);
      return { ...next, parts: last?.type === "reasoning"
        ? replaceLast(reply.parts, { ...last, text: last.text + event.text, ms: last.ms + ms })
        : [...reply.parts, { type: "reasoning", text: event.text, ms }] };
    }
    case "search":
      return { ...noteResponse(next, { usage: event.usage }), parts: [...reply.parts, { type: "search", query: event.query, shortened: event.shortened }] };
    case "sources": {
      const last = reply.parts.at(-1);
      return {
        ...next, parts: last?.type === "search" ? replaceLast(reply.parts, { ...last, sources: event.sources, error: event.error, ...(event.results && { results: event.results }) }) : reply.parts,
        // The model is called again.
        responses: [...reply.responses, { runId: run.id, model: reply.model }],
      };
    }
    case "page":
      return { ...noteResponse(next, { usage: event.usage }), parts: [...reply.parts, { type: "page", address: event.address }] };
    case "page_read": {
      const last = reply.parts.at(-1);
      return {
        ...next, parts: last?.type === "page" ? replaceLast(reply.parts, { ...last, read: event.read, error: event.error }) : reply.parts,
        // The model is called again.
        responses: [...reply.responses, { runId: run.id, model: reply.model }],
      };
    }
    case "step":
      return { ...next, parts: [...reply.parts, { type: "step", index: event.index, title: event.title }] };
    case "notes": {
      const at = reply.parts.findLastIndex(({ type }) => type === "step");
      const noted = noteResponse(next, { usage: event.usage });
      return {
        ...noted, parts: reply.parts.map((part, index) => index === at && part.type === "step" ? { ...part, ...(event.text && { notes: event.text }) } : part),
        // The model is called again.
        responses: [...noted.responses, { runId: run.id, model: reply.model }],
      };
    }
    case "outcome": {
      const { type, done, of, reason } = event;
      return { ...next, parts: [...reply.parts, { type, done, of, ...(reason && { reason }) }] };
    }
    case "steer":
      return { ...next, parts: [...reply.parts, { type: "steer", text: event.text }] };
    case "passage": {
      const { n, start, text } = event;
      const at = reply.parts.findLastIndex((part) => part.type === "page" && part.read?.n === n);
      return { ...next, parts: reply.parts.map((part, index) => index === at && part.type === "page" ? { ...part, passages: [...part.passages ?? [], { start, text }] } : part) };
    }
    case "tool": {
      const { call_id: callId, name, input, shortened, usage } = event;
      return { ...noteResponse(next, { usage }), parts: [...reply.parts, { type: "tool", callId, name, state: "input-available", input, shortened }] };
    }
    case "tool_output": {
      const last = reply.parts.at(-1);
      return last?.type === "tool" ? { ...next, parts: replaceLast(reply.parts, { ...last, output: { ...last.output, text: (last.output?.text ?? "") + event.text } }) } : next;
    }
    case "tool_result": {
      const { type: _, error, ...result } = event;
      const last = reply.parts.at(-1);
      return {
        ...next, parts: last?.type === "tool" ? replaceLast(reply.parts, { ...last, state: error ? "output-error" : "output-available", output: { ...last.output, ...result }, error }) : reply.parts,
        // The model is called again.
        responses: [...reply.responses, { runId: run.id, model: reply.model }],
      };
    }
    case "unsaved":
      return { ...next, unsavedFiles: event.reason };
    case "finish":
      return { ...next, status: "done", truncated: event.truncated || undefined, finishReason: event.reason };
    case "receipt":
      return noteResponse(next, { receipt: event.receipt });
    case "title":
      return { ...next, title: event.title };
    case "end":
      return endReply({ ...(event.usage ? noteResponse(next, { usage: event.usage }) : next), error: event.error }, event.state === "failed" ? "error" : event.state);
    default:
      return next;
  }
}

/** Adds to what the reply says about the current call of the model. */
export const noteResponse = (reply: AssistantMessage, about: Partial<ReplyResponse>): AssistantMessage => ({
  ...reply, responses: reply.responses.map((response, index) => index === reply.responses.length - 1 ? { ...response, ...about } : response),
});

/** Nothing more will come. */
export function endReply(reply: AssistantMessage, status: Exclude<ReplyStatus, "streaming">): AssistantMessage {
  return { ...reply, status, run: { ...reply.run, state: "over" } };
}

/** The receipts to check, unless that is done. Every call of the model counts. */
export function receiptsToCheck({ run, verification, responses, imported }: AssistantMessage): Receipt[] {
  if (imported || run.state !== "over" || verification?.state === "verified" || verification?.state === "failed") return [];
  return responses.flatMap(({ receipt }) => receipt ? [receipt] : []);
}

/** What to tell about a reply. No receipt comes after the end of a run, and a stop cuts off only the last call's. */
export function proofOf({ status, run, verification, parts, responses, imported }: AssistantMessage): Verification | undefined {
  if (imported) return { state: "imported" };
  const lacksReceipt = run.state === "over" && parts.length > 0 && responses.some(({ receipt }) => !receipt);
  const stopped = status === "stopped" && responses.slice(0, -1).every(({ receipt }) => receipt);
  return verification ?? (lacksReceipt ? { state: stopped ? "stopped" : "unproven" } : undefined);
}

/** A reply is as proven as the weakest of the model's calls, and not at all when one of them has no receipt. */
export function weakest(responses: readonly ReplyResponse[], found: readonly Verification[]): Verification | undefined {
  return found.find(({ state }) => state === "failed") ?? found.find(({ state }) => state === "unreachable")
    ?? (responses.every(({ receipt }) => receipt) ? found[0] : undefined);
}

const replaceLast = (parts: readonly MessagePart[], part: MessagePart) => [...parts.slice(0, -1), part];

const TITLE = 60;

/** By code points, so a cut never splits an emoji, and after a whole word where there are spaces. */
export function cutTitle(text: string): string {
  const points = [...text];
  if (points.length <= TITLE) return text;
  const words = points.slice(0, TITLE).join("").replace(/\s+\S*$/, "");
  return `${words.length > TITLE / 2 && words.length < TITLE ? words : points.slice(0, TITLE - 1).join("")}…`;
}

/** Models like to quote a title, end it with a period or mark it as a heading. */
export function cleanTitle(text: string): string {
  const line = text.trim().split("\n", 1)[0]!;
  return cutTitle(line.replace(/^[#\s"'“”‘’「《*]+|["'“”‘’」》*.。\s]+$/g, ""));
}
