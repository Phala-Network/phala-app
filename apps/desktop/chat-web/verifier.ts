// What the page takes from the ACI verifier, and the release list. `build.mjs` bundles it.
// The check of a report is in the worker alone, report-thread.ts.
export { readReleaseList } from "./release-list.js";
export { verifyReceipt } from "./src/receipt.js";
export { createOhttpFetch, OhttpError } from "./src/ohttp.js";

/** Set by build.mjs. The same in the worker. */
declare const BUILD: string;
export const build = BUILD;
