// The worker of `pdf-web.ts` and `pdf-pages-web.ts`, which say what it is for. It is a
// file of the page and not part of the bundle: pdf.js loads code by address, which a bundle
// could only do under a content policy that allows inline scripts.
/** A file of the app is not there. */
const unloaded = () => { postMessage({ trouble: "unloaded" }); throw new Error("Unloaded"); };

/** What pdf.js asks for only when a file needs it: which characters the codes of a font stand for, two fonts of signs, and how two kinds of scans are unpacked. */
const extras = ({ maps, parts }, draws) => {
  const known = {};
  const from = async (address) => (await (known[address] ??= fetch(address).then((response) => response.json())).catch(unloaded));
  return class {
    async fetch({ kind, filename }) {
      const file = kind === "cMapUrl" ? (await from(maps))[filename.replace(/\.bcmap$/, "")] : draws && (await from(parts))[filename];
      // Pictures, colours and glyph shapes are not needed for text.
      if (!file) throw new Error(`No ${filename}`);
      return Uint8Array.from(atob(file), (letter) => letter.charCodeAt(0));
    }
  };
};

/** Something of the page that is drawn now was left out. pdf.js only says so in a warning, here and in its parser (`pdf-warnings.js`). */
let missing = false;

const open = async (file, addresses, { getDocument, PDFWorker, VerbosityLevel }, options, draws) => {
  // Its warnings may quote the document. Of those of a page that is drawn nobody hears but this.
  const verbosity = draws ? VerbosityLevel.WARNINGS : VerbosityLevel.ERRORS;
  if (draws) console.warn = (text) => { if (/image isn't ready|FontFallback failed|during font loading/.test(text)) missing = true; };
  const parser = new Worker(addresses.worker, { type: "module" });
  parser.onerror = unloaded;
  parser.addEventListener("message", ({ data }) => { if (data?.leftOut) missing = true; });
  return getDocument({
    data: file, worker: PDFWorker.create({ port: parser, verbosity }), verbosity, enableXfa: false,
    BinaryDataFactory: extras(addresses, draws), cMapUrl: "cmaps/", useWorkerFetch: false, ...options,
  }).promise;
};

const textOf = async (page) => (await page.getTextContent()).items.map((item) => "str" in item ? item.str + (item.hasEOL ? "\n" : "") : "").join("");

const TEXT_ALONE = { useSystemFonts: false, disableFontFace: true, useWasm: false, isOffscreenCanvasSupported: false, isImageDecoderSupported: false };

async function read(document) {
  for (let number = 1; number <= document.numPages; number++) {
    const page = await document.getPage(number);
    const text = await textOf(page);
    page.cleanup();
    postMessage({ of: document.numPages, text });
  }
  postMessage({ trouble: undefined });
}

/** A picture in a file with more pixels is left out, and a page is never drawn with more. */
const MOST_PIXELS = 64_000_000;
const MOST_DRAWN = 8_000_000;
/** As PDF.js's own viewer keeps a page's larger pictures small. */
const MOST_PICTURE_BYTES = 128 * 1024 * 1024;
/** Of a page's text, for a screen reader. */
const MOST_SAID = 4000;

/** There is no page around it, so canvases are of this worker, and so are the fonts. What only a page can filter is drawn without. */
class Canvases {
  create(width, height) {
    const canvas = new OffscreenCanvas(width, height);
    return { canvas, context: canvas.getContext("2d", { willReadFrequently: true }) };
  }
  reset({ canvas }, width, height) { canvas.width = width; canvas.height = height; }
  destroy(one) { one.canvas.width = one.canvas.height = 0; one.canvas = one.context = null; }
  getNoAlphaContext(canvas) { return canvas.getContext("2d", { alpha: false, willReadFrequently: true }); }
}
class NoFilters {
  destroy() {}
}
for (const name of ["addFilter", "addHCMFilter", "addAlphaFilter", "addLuminosityFilter", "addKnockoutFilter", "addHighlightHCMFilter", "addSelectionHCMFilter", "addSelectionFilter"]) NoFilters.prototype[name] = () => "none";
NoFilters.prototype.createSelectionStyle = () => null;

const DRAWN = () => ({
  ownerDocument: { fonts: self.fonts }, CanvasFactory: Canvases, FilterFactory: NoFilters, disableWorkerRendering: true,
  maxImageSize: MOST_PIXELS, canvasMaxAreaInBytes: MOST_PICTURE_BYTES, isImageDecoderSupported: false, useSystemFonts: true, disableFontFace: false,
});

async function draw(document, number, width, AnnotationMode) {
  missing = false;
  const page = await document.getPage(number);
  const whole = page.getViewport({ scale: 1 });
  const scale = Math.min(width / whole.width, Math.sqrt(MOST_DRAWN / (whole.width * whole.height)));
  const viewport = page.getViewport({ scale });
  const canvas = new OffscreenCanvas(Math.max(1, Math.round(viewport.width)), Math.max(1, Math.round(viewport.height)));
  // What is filled into a form shows, as a picture. Links, sounds and attached files are nothing but that.
  await page.render({ canvas, canvasContext: canvas.getContext("2d", { alpha: false }), viewport, annotationMode: AnnotationMode.ENABLE, background: "#ffffff" }).promise;
  const picture = new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
  if (missing) incomplete.add(number);
  const text = await textOf(page).catch(() => "");
  page.cleanup();
  canvas.width = canvas.height = 0;
  postMessage({ page: number, picture, text: text.slice(0, MOST_SAID), more: text.length > MOST_SAID, missing: incomplete.has(number) }, [picture.buffer]);
}

/** The pages that lack something. Drawn again, pdf.js may know of it and not say it once more. */
const incomplete = new Set();
let asked = Promise.resolve();
let ready;

onmessage = async ({ data }) => {
  // One page after another: a page is asked for when it comes into view.
  if (data.page) {
    asked = asked.then(async () => {
      const { document, library } = await ready;
      await draw(document, data.page, data.width, library.AnnotationMode).catch(() => postMessage({ page: data.page }));
    });
    return;
  }
  const { file, addresses, most } = data;
  const library = await import(addresses.pdf).catch(unloaded);
  try {
    if (!most) return await read(await open(file, addresses, library, TEXT_ALONE, false));
    if (!self.OffscreenCanvas || !self.fonts) return postMessage({ trouble: "cannotDraw" });
    const document = await open(file, addresses, library, DRAWN(), true);
    ready = { document, library };
    const sizes = [];
    for (let number = 1; number <= Math.min(document.numPages, most); number++) {
      const { width, height } = (await document.getPage(number)).getViewport({ scale: 1 });
      sizes.push(height / width);
    }
    postMessage({ of: document.numPages, sizes });
  } catch (error) {
    postMessage({ trouble: error instanceof library.PasswordException ? "password" : "damaged" });
  }
};
