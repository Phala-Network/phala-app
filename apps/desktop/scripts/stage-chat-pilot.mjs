// The chat pilot as an app of its own in .nsh/chat-pilot: another identifier and
// no desktop-only native module. NSH ships only files inside an app's directory,
// so the shared sources and icons are copied there.
import { cp, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const app = path.join(root, ".nsh/chat-pilot");
await rm(app, { recursive: true, force: true });
await mkdir(app, { recursive: true });
const PDFJS = "node_modules/pdfjs-dist";
for (const source of ["src/nsh", "src/shared", "node_modules/@lobehub/icons-static-svg"]) {
  await cp(path.join(root, source), path.join(app, source), {
    recursive: true, filter: (file) => ![".nsh", "tsconfig.json"].includes(path.basename(file)),
  });
}
// As .js, which every web server sends as a script.
await mkdir(path.join(app, PDFJS));
for (const name of ["pdf", "pdf.worker"]) await cp(path.join(root, PDFJS, `legacy/build/${name}.min.mjs`), path.join(app, PDFJS, `${name}.js`));
// One file in place of 168: NSH ships only files that are imported by name.
const maps = (await readdir(path.join(root, PDFJS, "cmaps"))).filter((file) => file.endsWith(".bcmap"));
await writeFile(path.join(app, PDFJS, "cmaps.json"), JSON.stringify(Object.fromEntries(await Promise.all(maps.map(async (file) =>
  [file.slice(0, -".bcmap".length), await readFile(path.join(root, PDFJS, "cmaps", file), "base64")])))));
// The contract's samples stay where they are, two directories further up from here.
const contract = path.join(app, "src/nsh/chat/engine/contract.test.ts");
await writeFile(contract, (await readFile(contract, "utf8")).replaceAll("../services/", "../../../services/"));
// Moved, not copied: NSH reads the nsh.json nearest to the entry.
await rename(path.join(app, "src/nsh/chat/pilot/nsh.json"), path.join(app, "nsh.json"));
const { compilerOptions } = JSON.parse(await readFile(path.join(root, "src/nsh/tsconfig.json"), "utf8"));
await writeFile(path.join(app, "tsconfig.json"), JSON.stringify({
  extends: "./.nsh/tsconfig.json", compilerOptions, include: ["*.tsx", "src/nsh/chat/**/*"],
}));
await writeFile(path.join(app, "App.tsx"), 'import "./src/nsh/chat/pilot/App";\n');
// The phone app has another entry and links the PDF reader, which takes Rust to build.
if (process.argv.includes("--phone")) {
  await writeFile(path.join(app, "Phone.tsx"), 'import "./src/nsh/chat/pilot/Phone";\n');
  await cp(path.join(root, "ext/pdf-reader"), path.join(app, "ext/pdf-reader"), { recursive: true, filter: (file) => path.basename(file) !== "target" });
  const manifest = path.join(app, "nsh.json");
  await writeFile(manifest, JSON.stringify({
    ...JSON.parse(await readFile(manifest, "utf8")),
    dependencies: { "pdf-reader": { path: "./ext/pdf-reader", version: "0.17.0", targets: ["ios", "android"] } },
  }, null, 2));
}
console.log(app);
