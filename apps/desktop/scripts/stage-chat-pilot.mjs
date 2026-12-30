// The chat pilot as an app of its own in .nsh/chat-pilot: another identifier and
// no desktop-only native module. NSH ships only files inside an app's directory,
// so the shared sources and icons are copied there.
import { cp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const app = path.join(root, ".nsh/chat-pilot");
await rm(app, { recursive: true, force: true });
await mkdir(app, { recursive: true });
for (const source of ["src/nsh", "src/shared", "node_modules/@lobehub/icons-static-svg"]) {
  await cp(path.join(root, source), path.join(app, source), {
    recursive: true, filter: (file) => ![".nsh", "tsconfig.json"].includes(path.basename(file)),
  });
}
// The contract's samples stay where they are, two directories further up from here.
const contract = path.join(app, "src/nsh/chat/engine/contract.test.ts");
await writeFile(contract, (await readFile(contract, "utf8")).replaceAll("../services/", "../../../services/"));
// Moved, not copied: NSH reads the nsh.json nearest to the entry.
await rename(path.join(app, "src/nsh/chat/pilot/nsh.json"), path.join(app, "nsh.json"));
const { compilerOptions } = JSON.parse(await readFile(path.join(root, "src/nsh/tsconfig.json"), "utf8"));
await writeFile(path.join(app, "tsconfig.json"), JSON.stringify({
  extends: "./.nsh/tsconfig.json", compilerOptions, include: ["App.tsx", "src/nsh/chat/**/*"],
}));
await writeFile(path.join(app, "App.tsx"), 'import "./src/nsh/chat/pilot/App";\n');
console.log(app);
