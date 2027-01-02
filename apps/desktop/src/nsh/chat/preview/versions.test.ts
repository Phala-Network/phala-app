import { expect, test } from "nsh/test";
import type { Message, MessagePart } from "../engine/types";
import { fileKey, fileVersions, hasNewer, type Seen } from "./versions";

const gives = (path: string, blob: string, more = {}): MessagePart => ({ type: "tool", callId: blob, name: "give_file", state: "output-available", input: { path }, output: { file: { blob, name: path.split("/").at(-1)!, size: 1 } }, ...more });
const attached = (id: string, name: string): MessagePart => ({ type: "file", id, name, mediaType: "", size: 1, text: "" });
const picture = (id: string, name: string): MessagePart => ({ type: "image", id, name, dataUrl: "" });
const asked = (id: string, ...parts: MessagePart[]) => ({ role: "user", id, parts }) as unknown as Message;
const reply = (id: string, ...parts: MessagePart[]) => ({ role: "assistant", id, parts }) as unknown as Message;
/** The versions of a file, by their ids. */
const of = (messages: readonly Message[], message: string, id: string) => fileVersions(messages).get(fileKey(message, id))?.map(({ id }) => id);

test("the same path is the same file, and the same name in another folder is not", () => {
  const messages = [reply("r1", gives("/a/data.png", "a1"), gives("/b/data.png", "b1")), reply("r2", gives("/a/../a/./data.png", "a2"), gives("out.csv", "c1"), gives("/workspace/out.csv", "c2"))];
  expect([of(messages, "r1", "a1"), of(messages, "r1", "b1"), of(messages, "r2", "c2")]).toEqual([["a1", "a2"], ["b1"], ["c1", "c2"]]);
  // Of a path that was cut nobody knows the rest.
  expect(of([reply("r1", gives("/a/x", "x1", { shortened: true })), reply("r2", gives("/a/x", "x2"))], "r2", "x2")).toEqual(["x2"]);
});

test("an attached file is the first version only where the model worked on that upload", () => {
  const question = asked("q1", attached("up", "sales.xlsx"), picture("shot", "data.png"));
  expect(of([question, reply("r1", gives("/workspace/uploads/sales.xlsx", "x"))], "q1", "up")).toEqual(["up", "x"]);
  expect(of([question, reply("r1", gives("/workspace/sales.xlsx", "x"))], "r1", "x")).toEqual(["x"]);
  // One that is attached afterwards, and one of two that had the name.
  expect(of([reply("r0", gives("uploads/sales.xlsx", "x")), question], "r0", "x")).toEqual(["x"]);
  expect(of([question, asked("q2", attached("again", "sales.xlsx")), reply("r2", gives("uploads/sales.xlsx", "x"))], "r2", "x")).toEqual(["x"]);
  // A picture is in no list, so it has no arrows.
  const pictures = [question, reply("r1", gives("/workspace/data.png", "p1")), reply("r2", gives("/workspace/data.png", "p2")), reply("r3", gives("/workspace/uploads/data.png", "p3"))];
  expect([of(pictures, "q1", "shot"), of(pictures, "r2", "p2")]).toEqual([undefined, ["p1", "p2"]]);
  expect(of([{ ...question, erased: true }, reply("r1", gives("uploads/sales.xlsx", "x"))], "r1", "x")).toEqual(["x"]);
});

test("the open file goes on only to a version that was added after it", () => {
  const seen = (open: string, versions: string, messages: string): Seen => ({ open, versions: versions.split(" "), messages: messages.split(" ") });
  expect(hasNewer(seen("v1", "v1", "q1 r1"), seen("v1", "v1 v2", "q1 r1 q2 r2"))).toBe(true);
  expect(hasNewer(seen("v1", "v1", "q1 r1 q2 r2"), seen("v1", "v1 v2", "q1 r1 q2 r2"))).toBe(true);
  for (const [why, before, now] of [
    ["nothing was open before", undefined, seen("v1", "v1 v2", "r1 r2")],
    ["the person chose an older one", seen("v1", "v1 v2", "r1 r2"), seen("v1", "v1 v2 v3", "r1 r2 r3")],
    ["the newest was deleted", seen("v1", "v1 v2 v3", "r1 r2 r3"), seen("v1", "v1 v2", "r1 r2 r3")],
    ["another branch has one", seen("v1", "v1", "q1 r1 q2 r2"), seen("v1", "v1 v2", "q1 r1 q3 r3")],
    ["another file was opened", seen("w1", "w1", "r1"), seen("v1", "v1 v2", "r1")],
  ] as const) expect([why, hasNewer(before, now)]).toEqual([why, false]);
});
