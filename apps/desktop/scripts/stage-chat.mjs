// Chat for the web as an app of its own in .nsh/chat: another identifier and
// no desktop-only native module. NSH ships only files inside an app's directory,
// so the shared sources and icons are copied there.
//
// Alone it is the demo. With --service <file>, the settings of a service, it is the
// real app: without the demo's folder, so nothing of it can be in the build, and
// with what chat-web/build.mjs made. `addresses` in the settings are those of the service's
// instances, asked in this order for one that answers: the page reaches no others.
// It also writes `_headers` and `404.html`, what the web server must send with the build (web-headers.mjs).
import { cp, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { selectFeatures } from "./chat-features.mjs";
import { NOT_FOUND, permissions, webHeaders } from "./web-headers.mjs";

/** The frames for what a model wrote. Each has a policy of its own, in the file. */
const FRAMES = ["frame", "run"].map((name) => `src/nsh/chat/preview/${name}.html`);

/** What the server sends with such a file in place of the app's headers. Even opened alone it has no origin, and in Chromium no connection of any kind. */
async function frameRule(file) {
  const [, policy] = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(await readFile(path.join(root, file), "utf8"));
  // A build adds a hash to the name.
  return [`/assets/${file.replace(/html$/, "*")}`, {
    "! Content-Security-Policy": "", "! Permissions-Policy": "", "! Cache-Control": "",
    "Content-Security-Policy": `${policy}; sandbox allow-scripts; frame-ancestors 'self'`,
    "Permissions-Policy": permissions(), "Connection-Allowlist": "();webrtc=block", "X-DNS-Prefetch-Control": "off",
    // A kept copy would have the headers of its time.
    "Cache-Control": "no-store",
  }];
}

const root = path.resolve(import.meta.dirname, "..");
const app = path.join(root, ".nsh/chat");
const { values: { service } } = parseArgs({ options: { service: { type: "string" } } });
await rm(app, { recursive: true, force: true });
await mkdir(app, { recursive: true });
const PDFJS = "node_modules/pdfjs-dist";
for (const source of ["src/nsh", "src/shared", "node_modules/@lobehub/icons-static-svg", "node_modules/@mermaid-js/tiny"]) {
  await cp(path.join(root, source), path.join(app, source), {
    recursive: true, filter: (file) => ![".nsh", "tsconfig.json"].includes(path.basename(file)),
  });
}
// As .js, which every web server sends as a script.
await mkdir(path.join(app, PDFJS));
await cp(path.join(root, PDFJS, "legacy/build/pdf.min.mjs"), path.join(app, PDFJS, "pdf.js"));
await writeFile(path.join(app, PDFJS, "pdf.worker.js"), `${await readFile(path.join(root, "src/nsh/chat/documents/pdf-warnings.js"), "utf8")}${await readFile(path.join(root, PDFJS, "legacy/build/pdf.worker.min.mjs"), "utf8")}`);
// One file in place of 168: NSH ships only files that are imported by name.
const maps = (await readdir(path.join(root, PDFJS, "cmaps"))).filter((file) => file.endsWith(".bcmap"));
await writeFile(path.join(app, PDFJS, "cmaps.json"), JSON.stringify(Object.fromEntries(await Promise.all(maps.map(async (file) =>
  [file.slice(0, -".bcmap".length), await readFile(path.join(root, PDFJS, "cmaps", file), "base64")])))));
// What only some PDFs need to be drawn: two fonts of signs, and how JPEG 2000 and JBIG2 are unpacked.
const PARTS = ["standard_fonts/FoxitSymbol.pfb", "standard_fonts/FoxitDingbats.pfb", "wasm/openjpeg.wasm", "wasm/jbig2.wasm"];
await writeFile(path.join(app, PDFJS, "parts.json"), JSON.stringify(Object.fromEntries(await Promise.all(PARTS.map(async (file) =>
  [path.basename(file), await readFile(path.join(root, PDFJS, file), "base64")])))));
// Of pdf.js itself and of each thing that it brings: Apache-2.0 and BSD ask that they go along.
const LICENSES = ["LICENSE", "cmaps/LICENSE", "standard_fonts/LICENSE_FOXIT", "wasm/LICENSE_OPENJPEG", "wasm/LICENSE_PDFJS_OPENJPEG", "wasm/LICENSE_JBIG2", "wasm/LICENSE_PDFJS_JBIG2"];
await writeFile(path.join(app, PDFJS, "licenses.txt"), (await Promise.all(LICENSES.map(async (file) => `pdfjs-dist/${file}\n\n${await readFile(path.join(root, PDFJS, file), "utf8")}`))).join(`\n\n${"=".repeat(80)}\n\n`));
// The contract's samples stay where they are, two directories further up from here.
for (const name of ["engine/contract", "engine/frozen", "service/sum"]) {
  const test = path.join(app, `src/nsh/chat/${name}.test.ts`);
  await writeFile(test, (await readFile(test, "utf8")).replaceAll("../services/", "../../../services/"));
}
// Moved, not copied: NSH reads the nsh.json nearest to the entry.
await rename(path.join(app, "src/nsh/chat/app/nsh.json"), path.join(app, "nsh.json"));
const { compilerOptions } = JSON.parse(await readFile(path.join(root, "src/nsh/tsconfig.json"), "utf8"));
await writeFile(path.join(app, "tsconfig.json"), JSON.stringify({
  extends: "./.nsh/tsconfig.json", compilerOptions, include: ["*.tsx", "src/nsh/chat/**/*"],
}));
const chat = path.join(app, "src/nsh/chat");
if (service) {
  const settings = JSON.parse(await readFile(service, "utf8"));
  // The page may reach nothing else: the service, the list of releases, the sign-ins, and the certificates that the verifier checks the hardware with.
  // The apps for phones have a sign-in of their own.
  const { addresses, releases, signIn = {}, passkeys } = settings;
  if (!Array.isArray(addresses) || !addresses.length) throw new Error("`addresses` names at least one instance of the service.");
  if (signIn.phala) signIn.phala.shortTokens = process.env.CHAT_PHALA_SHORT_TOKENS === "1";
  if (signIn.redpill) signIn.redpill.shortTokens = process.env.CHAT_REDPILL_SHORT_TOKENS === "1";
  const reached = [...addresses, ...(releases.url ? [releases.url] : []), ...Object.values(signIn).flatMap(({ token, account, key, balance, revoke }) => [token, account, key, balance, revoke].filter(Boolean))];
  const manifest = path.join(app, "nsh.json");
  const declared = JSON.parse(await readFile(manifest, "utf8"));
  declared.capabilities.network = {
    http: [...new Set([...reached.map((address) => new URL(address).origin), "https://pccs.phala.network"])]
      .map((origin) => new URL(origin)).map(({ protocol, hostname }) => ({ host: hostname, schemes: [protocol.slice(0, -1)] })),
  };
  await writeFile(manifest, JSON.stringify(declared));
  await writeFile(path.join(app, "404.html"), NOT_FOUND);
  // A worker reaches only what is beside or below it, so `finish-web.mjs` puts it beside the page.
  await cp(path.join(root, "src/nsh/chat/app/notice.js"), path.join(app, "notice.js"));
  await writeFile(path.join(app, "_headers"), webHeaders({
    // Firefox saves a file through a frame, and `FRAMES` are files of the app.
    hosts: declared.capabilities.network.http, frames: "'self' blob:", features: { microphone: "self" },
    rules: {
      // Browsers look for a new one by themselves, under the same name.
      "/notice.js": { "! Cache-Control": "", "Cache-Control": "no-cache" },
      ...Object.fromEntries(await Promise.all(FRAMES.map(frameRule))),
      // An old one would hide that a release was withdrawn.
      ...(releases.url && { [`${new URL(releases.url).pathname.replace(/\/*$/, "")}/metadata/timestamp.json`]: { "Cache-Control": "no-store" } }),
    },
  }));
  // Its tests use the demo's samples.
  await rm(path.join(chat, "demo"), { recursive: true });
  for (const file of await readdir(chat, { recursive: true })) if (/\.test\.tsx?$/.test(file)) await rm(path.join(chat, file));
  await writeFile(path.join(app, "App.tsx"), `import { startWeb } from "./src/nsh/chat/app/App";\nvoid startWeb(${JSON.stringify({ addresses, releases, signIn, passkeys })});\n`);
} else await writeFile(path.join(app, "App.tsx"), 'import "./src/nsh/chat/demo/App";\n');
await selectFeatures(app, "web");
console.log(app);
