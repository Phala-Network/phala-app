// PDFs where Rust reads them (pdf_oxide, MIT or Apache-2.0): in a program of its
// own on the desktop, in a thread with narrower limits on phones. See
// `ext/pdf-reader`.
import { DocumentError, type ReadPdf, type Trouble } from "./document";

type Report = { text: string; of: number } | { trouble: Trouble };

/** `read` gives a JSON array of reports. */
export const pdfReader = (read: (file: Uint8Array, room: number) => Promise<string>): ReadPdf => async (file, { room, signal }) => {
  const reports: Report[] = JSON.parse(await read(file, room));
  signal.throwIfAborted();
  const pages = reports.flatMap((report) => "text" in report ? report : []);
  const trouble = reports.find((report) => "trouble" in report)?.trouble;
  // The pages before the trouble are as good as any others: the message says how many there are.
  if (!pages.some(({ text }) => text.trim()) && (trouble || !pages.length)) throw new DocumentError(trouble ?? "damaged");
  return { pages: pages.map(({ text }) => text), of: pages[0]!.of };
};
