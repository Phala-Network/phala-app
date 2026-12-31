import { expect, test } from "nsh/test";
import { fromUtf8, readAll, utf8 } from "./bytes";
import { contentOf } from "./channel";

const pieces = (...all: string[]) => new ReadableStream<Uint8Array>({
  start(controller) {
    for (const piece of all) controller.enqueue(utf8(piece));
    controller.close();
  },
});
const read = async (size: string, ...all: string[]) => fromUtf8(await readAll(contentOf(pieces(...all), size)));

test("zeros after the content are cut off, and an answer that is too short is none", async () => {
  expect(await read("5", "abc", "de\0", "\0\0")).toBe("abcde");
  expect(await read("5", "abcde")).toBe("abcde");
  expect(await read("0", "\0\0")).toBe("");
  for (const [size, ...all] of [["5", "abcd"], ["1"], ["", "a"], ["-1", "a"], ["0x1", "a"], ["1, 1", "a"]] as const) {
    await expect(read(size, ...all)).rejects.toMatchObject({ kind: "interrupted" });
  }
});
