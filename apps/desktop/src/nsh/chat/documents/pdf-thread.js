// The worker of `pdf-web.ts`, which says what it is for. It is a file of the
// page and not part of the bundle: pdf.js loads code by address, which a bundle
// could only do under a content policy that allows inline scripts.
/** A file of the app is not there. */
const unloaded = () => { postMessage({ trouble: "unloaded" }); throw new Error("Unloaded"); };

/** Which characters the codes of a font that is not in the file stand for: 1 MB, so only fetched for such a file. */
const characterMaps = (address) => {
  let known;
  return class {
    async fetch({ filename }) {
      known ??= fetch(address).then((response) => response.json());
      const map = (await known.catch(unloaded))[filename.replace(/\.bcmap$/, "")];
      // Pictures, colours and glyph shapes are not needed for text.
      if (!map) throw new Error(`No ${filename}`);
      return Uint8Array.from(atob(map), (letter) => letter.charCodeAt(0));
    }
  };
};

onmessage = async ({ data: { file, addresses } }) => {
  const { getDocument, PasswordException, PDFWorker, VerbosityLevel } = await import(addresses.pdf).catch(unloaded);
  try {
    // Its warnings may quote the document.
    const verbosity = VerbosityLevel.ERRORS;
    const parser = new Worker(addresses.worker, { type: "module" });
    parser.onerror = unloaded;
    const document = await getDocument({
      data: file, worker: PDFWorker.create({ port: parser, verbosity }), verbosity,
      BinaryDataFactory: characterMaps(addresses.maps), cMapUrl: "cmaps/", useWorkerFetch: false, useSystemFonts: false, disableFontFace: true,
      useWasm: false, enableXfa: false, isOffscreenCanvasSupported: false, isImageDecoderSupported: false,
    }).promise;
    for (let number = 1; number <= document.numPages; number++) {
      const page = await document.getPage(number);
      const { items } = await page.getTextContent();
      page.cleanup();
      postMessage({ of: document.numPages, text: items.map((item) => "str" in item ? item.str + (item.hasEOL ? "\n" : "") : "").join("") });
    }
    postMessage({ trouble: undefined });
  } catch (error) {
    postMessage({ trouble: error instanceof PasswordException ? "password" : "damaged" });
  }
};
