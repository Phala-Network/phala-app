// PDFs in a browser: pdf.js (Mozilla, Apache-2.0) parses in a worker, which has
// its own memory and can be stopped. Of the file it gets the bytes and nothing
// of the chat. Version 6 evaluates no code, and the part that would run a PDF's
// own scripts (pdf.sandbox) is not shipped.
import { host } from "nsh";
import "../../../../node_modules/pdfjs-dist/licenses.txt?url";
import maps from "../../../../node_modules/pdfjs-dist/cmaps.json?url";
import pdf from "../../../../node_modules/pdfjs-dist/pdf.js?url";
import worker from "../../../../node_modules/pdfjs-dist/pdf.worker.js?url";
import { DocumentError, type ReadPdf, sizeOf, type Trouble } from "./document";
import thread from "./pdf-thread.js?url";

const TIME_LIMIT = 60_000;

type Report = { of: number; text: string } | { trouble: Trouble | undefined };

export const address = async (asset: string) => String(await host.call("asset.url", asset));

export const readPdf: ReadPdf = async (file, { room, signal, onPage }) => {
  const [start, ...rest] = await Promise.all([thread, pdf, worker, maps].map(address));
  const reader = new Worker(start!, { type: "module" });
  const pages: string[] = [];
  let of = 0;
  let left = room;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      timer = setTimeout(() => reject(new DocumentError("tooSlow")), TIME_LIMIT);
      // Nothing in it throws: it did not load.
      reader.onerror = () => reject(new DocumentError("unloaded"));
      reader.onmessage = ({ data }: MessageEvent<Report>) => {
        if ("trouble" in data) return data.trouble ? reject(new DocumentError(data.trouble)) : resolve();
        pages.push(data.text);
        of = data.of;
        onPage?.(pages.length, of);
        if ((left -= sizeOf(data.text)) < 0) resolve();
      };
      reader.postMessage({ file, addresses: { pdf: rest[0], worker: rest[1], maps: rest[2] } }, [file.buffer as ArrayBuffer]);
    });
  } catch (error) {
    // The pages before the trouble are as good as any others: the message says how many there are.
    if (signal.aborted || !pages.some((text) => text.trim())) throw error;
  } finally {
    clearTimeout(timer);
    // Its parser is a worker of its own and ends with it.
    reader.terminate();
  }
  return { pages, of };
};
