// Writes .nsh/AppWithService.tsx, the desktop app with the chat service of a settings
// file: node scripts/chat-entry.mjs <service.json>. The file is the one of stage-chat.mjs.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const { addresses, releases } = JSON.parse(await readFile(process.argv[2], "utf8"));
if (!Array.isArray(addresses) || !addresses.length) throw new Error("`addresses` names at least one instance of the service.");
const entry = path.join(root, ".nsh/AppWithService.tsx");
await mkdir(path.dirname(entry), { recursive: true });
await writeFile(entry, `import { startWithService } from "../src/nsh/AppWithService";\nawait startWithService(${JSON.stringify({ addresses, releases })});\n`);
console.log(entry);
