// What a reply says of its work. The same rule for commands, files and folders.
import { expect, test } from "nsh/test";
import { hasDetails, reasonOf, stepLabel, workLabel } from "./Computer";
import type { AssistantMessage, MessagePart, ToolPart } from "./engine/types";
import { replyRows, shownParts, workEnd } from "./reply-parts";

type Step = (how: "done" | "failed" | "open") => ToolPart;
const step = (name: string, input: ToolPart["input"], text: string, failure: Partial<ToolPart>): Step => (how) => ({
  type: "tool", callId: "", name, input, state: how === "open" ? "input-available" : "output-available", ...how === "done" ? { output: { text } } : how === "failed" && failure,
});
const kinds = {
  command: step("run_command", { command: "python3 a.py", description: "Adding up" }, "ok", { output: { text: "Traceback", exit: 2 } }),
  file: step("write_file", { path: "/workspace/out/a.csv", content: "1" }, "", { error: "refused", output: { text: "a.csv: no room" } }),
  folder: step("folder_read", { folder: 0, path: "old/plan.pdf" }, "Plan", { error: "refused", output: { text: "Could not read this document or folder." } }),
};
const words: MessagePart = { type: "text", text: "Once more." };
const thought: MessagePart = { type: "reasoning", text: "So", ms: 1000 };

const linesOf = (parts: MessagePart[], status: AssistantMessage["status"] = "done") => {
  const end = workEnd({ parts, status, run: { id: "r", cursor: 0, state: "over" } as AssistantMessage["run"] });
  return replyRows(shownParts(parts)).flatMap(({ work }) => {
    const steps = work?.flatMap(({ part }) => part.type === "tool" ? part : []) ?? [];
    return steps.length ? workLabel(steps, { end: work!.some(({ index }) => index === end?.index) ? end!.how : undefined }) : [];
  });
};

const table: Record<keyof typeof kinds, { own: Record<"done" | "failed" | "open" | "stopped", string>; group: string; why: string }> = {
  command: { own: { done: "Adding up", failed: "Failed · Adding up", open: "Not finished · Adding up", stopped: "Stopped · Adding up" }, group: "2 steps", why: "Exit code: 2" },
  file: { own: { done: "Wrote a.csv", failed: "a.csv could not be written", open: "Writing a.csv did not finish", stopped: "Stopped · Writing a.csv" }, group: "2 steps", why: "a.csv: no room" },
  folder: { own: { done: "Read old/plan.pdf", failed: "Could not read old/plan.pdf", open: "Reading old/plan.pdf did not finish", stopped: "Stopped · Reading old/plan.pdf" }, group: "Read 1 file", why: "It could not be opened. It may be damaged, locked or gone." },
};

for (const kind of ["command", "file", "folder"] as const) {
  const of = kinds[kind], { own, group, why } = table[kind];
  const well = kind === "folder" ? group : `Worked on the computer · ${group}`;
  test(`${kind}: one step says what it did, with its path and how far it came`, () => {
    expect([linesOf([of("done")]), linesOf([of("failed"), words]), linesOf([of("open")], "interrupted"), linesOf([of("open")], "stopped")])
      .toEqual([[own.done], [own.failed], [own.open], [own.stopped]]);
    // The retry after other words is work of its own, and the failure before them stays with its step.
    expect(linesOf([of("failed"), words, of("done"), words])).toEqual([own.failed, own.done]);
  });
  test(`${kind}: several steps say only how the work ended`, () => {
    expect(linesOf([of("done"), thought, of("done"), words])).toEqual([well]);
    expect(linesOf([of("failed"), thought, of("done"), words])).toEqual([well]);
    expect(linesOf([of("done"), of("failed"), words])).toEqual([`Last step failed · ${group}`]);
    expect(linesOf([of("done"), of("open")], "interrupted")).toEqual([`Not finished · ${group}`]);
    expect(linesOf([of("done"), of("open")], "stopped")).toEqual([`Stopped · ${group}`]);
    // Its last step failed, and the work went on after other words.
    expect(linesOf([of("done"), of("failed"), words, of("done")])).toEqual([well, own.done]);
  });
  test(`${kind}: every step opens, and one that failed has its name and reason inside`, () => {
    expect((["done", "failed", "open"] as const).map((how) => hasDetails(of(how)))).toEqual([true, true, true]);
    expect([stepLabel(of("failed")), reasonOf(of("failed")), reasonOf(of("done"))]).toEqual([own.failed, why, ""]);
    expect(reasonOf(of("open"))).toBe("No result came from this step.");
  });
}

test("page and document lines use the same ending as other work, keeping failures inside after a retry", () => {
  const page = { type: "page", address: "https://example.org" } as const;
  const failed = { ...page, error: "notFound" };
  const read = { ...page, read: { n: 1, url: page.address, title: "Agenda", text: "Noon" } };
  const edit = step("document_edit", {}, "draft", { error: "unavailable" });
  expect(stepLabel(failed)).toBe(reasonOf(failed));
  expect(reasonOf(edit("failed"))).toBe("The document is no longer available to edit.");
  expect(workLabel([failed, read])).toBe("Read 1 page");
  expect(workLabel([edit("failed"), edit("done")])).toBe("2 document steps");
  for (const [done, failure, open, summary] of [[read, failed, page, "Read 1 page"], [edit("done"), edit("failed"), edit("open"), "2 document steps"]] as const) {
    for (const [status, last, expected] of [["stopped", open, "Stopped"], ["interrupted", open, "Not finished"], ["done", failure, "Last step failed"]] as const) {
      const parts = [done, last];
      const end = workEnd({ parts, status, run: { id: "r", cursor: 0, state: "over" } as AssistantMessage["run"] });
      expect(end?.index).toBe(1);
      expect(workLabel(parts, { end: end?.how })).toBe(`${expected} · ${summary}`);
    }
  }
});

test("folder decisions explain why no file was created after a read", () => {
  const refused = (text: string) => step("folder_create", { path: "agenda.md" }, "", { error: "refused", output: { text } })("failed");
  expect(linesOf([kinds.folder("done"), refused("Denied. Do not retry.")])).toEqual(["You declined to create agenda.md · Read 1 file"]);
  expect(linesOf([kinds.folder("done"), refused("Name already in use. Choose another name.")])).toEqual(["agenda.md already exists · Read 1 file"]);
});
