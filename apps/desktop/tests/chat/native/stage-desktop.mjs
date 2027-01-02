// Puts the whole desktop app with the chat service into .nsh/desktop:
// node stage-desktop.mjs <settings.json> [--test-root]
import { cp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { selectFeatures } from "../../../scripts/chat-features.mjs";
import targets from "../../../scripts/features.json" with { type: "json" };
import { manifestFor } from "./modules.mjs";

const { values: { "test-root": testRoot, "folder-read": read }, positionals: [settings] } = parseArgs({ allowPositionals: true, options: { "test-root": { type: "boolean" }, "folder-read": { type: "boolean" } } });
const root = path.resolve(import.meta.dirname, "../../..");
const target = read ? "desktop-folder-read" : "desktop-service";
const app = path.join(root, path.dirname(targets[target].entry));
await rm(app, { recursive: true, force: true });
for (const source of ["src", "assets", "brand", "src-tauri/icons", "node_modules/@lobehub/icons-static-svg", "node_modules/pdfjs-dist", "node_modules/@mermaid-js"]) {
  await cp(path.join(root, source), path.join(app, source), { recursive: true, filter: (file) => path.basename(file) !== ".nsh" });
}
await selectFeatures(app, target);
await cp(path.join(import.meta.dirname, "desktop.test.ts"), path.join(app, "desktop.test.ts"));
const { addresses, releases } = JSON.parse(await readFile(settings, "utf8"));
await writeFile(path.join(app, "App.tsx"), `import { startWithService } from "./src/nsh/AppWithService";\nvoid startWithService(${JSON.stringify({ addresses, releases })});\n`);
const manifest = await manifestFor(app, testRoot);
if (targets[target].features.includes("folder-read")) manifest.dependencies["chat-host"].features.push("folder-read");
await writeFile(path.join(app, "nsh.json"), JSON.stringify({ ...manifest, entry: "App.tsx" }));
