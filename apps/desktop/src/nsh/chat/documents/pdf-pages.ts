// The pages of a PDF as pictures, where the platform can draw them.

/** More are in the file alone. */
export const MOST_PAGES = 200;

export interface PdfPage {
  /** An address of the picture, or nothing when the page cannot be drawn. */
  source?: string;
  /** For a screen reader. */
  text: string;
}

export interface PdfPages {
  /** Of each page that can be shown, its height for a width of 1. */
  sizes: readonly number[];
  /** How many pages the document has. */
  of: number;
  /** Draws a page, `width` pixels wide at most. Rejects with a `DocumentError` once the document has to be given up. */
  draw(page: number, width: number): Promise<PdfPage>;
  close(): void;
}

/** There is no means for it here. */
export class CannotDraw extends Error {}

/** Opens a PDF apart from the chat: it gets the file and nothing else. Rejects with a `DocumentError` or with `CannotDraw`. */
export type DrawPdf = (file: Uint8Array) => Promise<PdfPages>;
