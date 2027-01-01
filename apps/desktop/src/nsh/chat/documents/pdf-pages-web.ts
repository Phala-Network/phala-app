// The pages of a PDF in a browser, drawn by pdf.js in the worker that `pdf-web.ts`
// describes. A file that a model made may be hostile. In it nothing runs, its links
// are only drawn, and one that takes too long ends with its worker, so the chat never waits.
import maps from "../../../../node_modules/pdfjs-dist/cmaps.json?url";
import parts from "../../../../node_modules/pdfjs-dist/parts.json?url";
import pdf from "../../../../node_modules/pdfjs-dist/pdf.js?url";
import worker from "../../../../node_modules/pdfjs-dist/pdf.worker.js?url";
import { toBase64 } from "../service/bytes";
import { DocumentError, type Trouble } from "./document";
import { CannotDraw, type DrawPdf, MOST_PAGES, type PdfPage } from "./pdf-pages";
import { address } from "./pdf-web";
import thread from "./pdf-thread.js?url";

/** To open it, and for each page. */
const TIME_LIMIT = 20_000;

type Report = { of: number; sizes: number[] } | { trouble: Trouble | "cannotDraw" } | { page: number; picture?: Uint8Array<ArrayBuffer>; text?: string; more?: boolean; missing?: boolean };

export const drawPdf: DrawPdf = async (file, signal) => {
  const [start, ...rest] = await Promise.all([thread, pdf, worker, maps, parts].map(address));
  signal.throwIfAborted();
  const reader = new Worker(start!, { type: "module" });
  const waiting = new Map<number, { resolve: (page: PdfPage) => void; reject: (error: Error) => void }>();
  let ended: Error | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const end = (error: Error) => {
    ended ??= error;
    clearTimeout(timer);
    // Its parser is a worker of its own and ends with it.
    reader.terminate();
    for (const { reject } of waiting.values()) reject(ended);
    waiting.clear();
  };
  /** From now on for the next answer. */
  const wait = () => {
    clearTimeout(timer);
    timer = setTimeout(() => end(new DocumentError("tooSlow")), TIME_LIMIT);
  };
  const opened = new Promise<{ of: number; sizes: number[] }>((resolve, reject) => {
    waiting.set(0, { resolve: () => {}, reject });
    // Nothing in it throws: it did not load, or it has no memory left.
    reader.onerror = () => end(new DocumentError(waiting.has(0) ? "unloaded" : "unpacked"));
    reader.onmessage = ({ data }: MessageEvent<Report>) => {
      if ("trouble" in data) return end(data.trouble === "cannotDraw" ? new CannotDraw() : new DocumentError(data.trouble));
      clearTimeout(timer);
      if ("sizes" in data) {
        waiting.delete(0);
        return resolve(data);
      }
      const { page, picture, text = "", more, missing } = data;
      waiting.get(page)?.resolve({ source: picture && `data:image/png;base64,${toBase64(picture)}`, text, more, missing });
      waiting.delete(page);
      if (waiting.size) wait();
    };
  });
  signal.addEventListener("abort", () => end(new DocumentError("unloaded")), { once: true });
  wait();
  reader.postMessage({ file, addresses: { pdf: rest[0], worker: rest[1], maps: rest[2], parts: rest[3] }, most: MOST_PAGES }, [file.buffer as ArrayBuffer]);
  const { of, sizes } = await opened;
  return {
    of, sizes,
    draw: (page, width) => new Promise((resolve, reject) => {
      if (ended) return reject(ended);
      const before = waiting.get(page);
      if (!waiting.size) wait();
      // Asked for twice, both get the first answer.
      waiting.set(page, { resolve: (drawn) => { before?.resolve(drawn); resolve(drawn); }, reject: (error) => { before?.reject(error); reject(error); } });
      if (!before) reader.postMessage({ page, width: Math.round(width) });
    }),
    close: () => end(new DocumentError("unloaded")),
  };
};
