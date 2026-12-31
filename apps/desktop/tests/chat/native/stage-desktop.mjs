// Puts the whole desktop app with the chat service into .nsh/desktop:
// node stage-desktop.mjs <settings.json> [--test-root]
// Only there may its native module trust stand-in hardware.
import { cp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

const { values: { "test-root": testRoot }, positionals: [settings] } = parseArgs({ allowPositionals: true, options: { "test-root": { type: "boolean" } } });
const root = path.resolve(import.meta.dirname, "../../..");
const app = path.join(root, ".nsh/desktop");
await rm(app, { recursive: true, force: true });
for (const source of ["src", "assets", "brand", "src-tauri/icons", "node_modules/@lobehub/icons-static-svg", "node_modules/pdfjs-dist", "node_modules/@mermaid-js"]) {
  await cp(path.join(root, source), path.join(app, source), { recursive: true, filter: (file) => path.basename(file) !== ".nsh" });
}
await cp(path.join(import.meta.dirname, "desktop.test.ts"), path.join(app, "desktop.test.ts"));
const { addresses, releases } = JSON.parse(await readFile(settings, "utf8"));
await writeFile(path.join(app, "App.tsx"), `import { startWithService } from "./src/nsh/AppWithService";\nvoid startWithService(${JSON.stringify({ addresses, releases })});\n`);
const manifest = JSON.parse(await readFile(path.join(root, "nsh.json"), "utf8"));
for (const module of Object.values(manifest.dependencies)) module.path = path.relative(app, path.join(root, module.path));
manifest.dependencies["chat-host"].features.push("test-folder", ...(testRoot ? ["test-root"] : []));
await writeFile(path.join(app, "nsh.json"), JSON.stringify({ ...manifest, entry: "App.tsx" }));
