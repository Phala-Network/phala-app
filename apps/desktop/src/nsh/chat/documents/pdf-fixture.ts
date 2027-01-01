// PDFs for the demo and the tests, written by hand: what a page draws, and more objects if needed.
const encoder = new TextEncoder();

export interface PdfParts {
  /** What each page draws, in the language of PDF. */
  pages: readonly string[];
  /** In points: A4 unless it says otherwise. */
  size?: readonly [number, number];
  /** Names for /F1, /F2 … */
  fonts?: readonly string[];
  /** More in the document's catalog, in every page, and among its resources. */
  catalog?: string;
  page?: string;
  resources?: string;
  /** More objects, by number from 100 on, each with a stream if it has one. */
  objects?: Readonly<Record<number, string | readonly [head: string, stream: Uint8Array]>>;
}

export function pdfOf({ pages, size = [595, 842], fonts = ["Helvetica", "Helvetica-Bold"], catalog = "", page = "", resources = "", objects = {} }: PdfParts): Uint8Array<ArrayBuffer> {
  const chunks: Uint8Array[] = [];
  const places = new Map<number, number>();
  let at = 0;
  const write = (part: string | Uint8Array) => {
    const bytes = typeof part === "string" ? encoder.encode(part) : part;
    chunks.push(bytes);
    at += bytes.length;
  };
  const object = (number: number, head: string, stream?: Uint8Array) => {
    places.set(number, at);
    write(`${number} 0 obj\n${stream ? head.replace(/>>$/, `/Length ${stream.length}>>`) : head}\n`);
    if (stream) { write("stream\n"); write(stream); write("\nendstream\n"); }
    write("endobj\n");
  };
  const pageAt = (index: number) => 10 + 2 * index;
  // So many pages are after the other objects.
  const first = pages.length > 40 ? 1000 : 0;
  write("%PDF-1.7\n");
  object(1, `<</Type/Catalog/Pages 2 0 R${catalog}>>`);
  object(2, `<</Type/Pages/Count ${pages.length}/Kids[${pages.map((_, index) => `${first + pageAt(index)} 0 R`).join(" ")}]>>`);
  const named = fonts.map((font, index) => `/F${index + 1}<</Type/Font/Subtype/Type1/BaseFont/${font}/Encoding/WinAnsiEncoding>>`).join("");
  pages.forEach((drawn, index) => {
    const number = first + pageAt(index);
    object(number, `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${size.join(" ")}]/Resources<</Font<<${named}>>${resources}>>/Contents ${number + 1} 0 R${page}>>`);
    object(number + 1, "<<>>", encoder.encode(drawn));
  });
  for (const [number, what] of Object.entries(objects)) typeof what === "string" ? object(Number(number), what) : object(Number(number), what[0], what[1]);
  const start = at;
  const last = Math.max(...places.keys()) + 1;
  write(`xref\n0 ${last}\n0000000000 65535 f \n`);
  for (let number = 1; number < last; number++) write(places.has(number) ? `${String(places.get(number)).padStart(10, "0")} 00000 n \n` : "0000000000 65535 f \n");
  write(`trailer\n<</Size ${last}/Root 1 0 R>>\nstartxref\n${start}\n%%EOF\n`);
  const whole = new Uint8Array(at);
  let to = 0;
  for (const chunk of chunks) { whole.set(chunk, to); to += chunk.length; }
  return whole;
}

/** One line of a page. */
export const line = (x: number, y: number, size: number, text: string, font = 1) =>
  `BT /F${font} ${size} Tf ${x} ${y} Td (${text.replace(/[\\()]/g, "\\$&")}) Tj ET\n`;
