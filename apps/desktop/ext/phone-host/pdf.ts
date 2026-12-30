// The pages of a PDF, with the shape the shared UI expects (`ReadPdf` in
// src/nsh/chat/documents/document.ts). Rust reads them, off the UI's thread.
import { PhonePdf } from "phone-host";
import { DocumentError, type ReadPdf, sizeOf } from "../nsh/chat/documents/document";

const TIME_LIMIT = 60_000;
/** More than any model reads. It ends a file that claims endless empty pages. */
const PAGE_LIMIT = 2000;

export const readPdf: ReadPdf = async (file, { room, signal, onPage }) => {
  const pages: string[] = [];
  let of = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // A page cannot be stopped halfway, so its reading is left to end by itself.
  const ended = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    timer = setTimeout(() => reject(new DocumentError("tooSlow")), TIME_LIMIT);
  });
  try {
    const pdf = await Promise.race([PhonePdf.open(file), ended]);
    of = pdf.pages;
    let left = room;
    while (pages.length < Math.min(of, PAGE_LIMIT) && left >= 0) {
      const text = await Promise.race([pdf.text(pages.length), ended]);
      pages.push(text);
      onPage?.(pages.length, of);
      left -= sizeOf(text);
    }
  } catch (error) {
    // The pages before the trouble are as good as any others: the message says how many there are.
    if (signal.aborted || !pages.some((text) => text.trim())) throw trouble(error);
  } finally {
    clearTimeout(timer);
  }
  return { pages, of };
};

function trouble(error: unknown): unknown {
  if (!(error instanceof Error) || !("code" in error)) return error;
  return new DocumentError(error.code === "password" ? "password" : "damaged");
}
