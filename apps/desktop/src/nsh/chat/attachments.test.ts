import { expect, test } from "nsh/test";
import { originalOf, readSource } from "./attachments";
import type { ReadPdf } from "./documents/document";
import { utf8 } from "./service/bytes";

/** Hands the memory of the file to another thread, as the reader in a browser does. */
const readPdf: ReadPdf = async (file) => {
  (file.buffer as ArrayBuffer & { transfer(): ArrayBuffer }).transfer();
  expect(file.length).toBe(0);
  return { pages: ["Its text"], of: 1 };
};

test("a PDF is attached although its reader takes the bytes, and stays at hand only where a computer can use it", async () => {
  const attach = async (original?: number) => {
    const attached = await readSource({ name: "a.pdf", type: "application/pdf", size: 4, read: async () => utf8("%PDF") }, { room: 100_000, signal: new AbortController().signal, readPdf, original });
    if (typeof attached === "string" || attached.type !== "file") throw new Error(JSON.stringify(attached));
    expect(attached.text).toContain("Its text");
    return originalOf(attached.id);
  };
  expect(await attach()).toBe(undefined);
  expect(await attach(3)).toBe(undefined);
  expect(await attach(4)).toEqual(utf8("%PDF"));
});
