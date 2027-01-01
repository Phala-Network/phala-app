// Writes .nsh/AppWithService.tsx, the desktop app with the chat service of a settings
// file: node scripts/chat-entry.mjs <service.json>. The file is the one of stage-chat.mjs.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

/** The source of such an entry, which finds `AppWithService` at `app`. */
export async function serviceEntry(file, app) {
  const { addresses, releases } = JSON.parse(await readFile(file, "utf8"));
  if (!Array.isArray(addresses) || !addresses.length) throw new Error("`addresses` names at least one instance of the service.");
  return `import { startWithService } from "${app}";\nawait startWithService(${JSON.stringify({ addresses, releases })});\n`;
}

if (import.meta.main) {
  const entry = path.resolve(import.meta.dirname, "../.nsh/AppWithService.tsx");
  await mkdir(path.dirname(entry), { recursive: true });
  await writeFile(entry, await serviceEntry(process.argv[2], "../src/nsh/AppWithService"));
  console.log(entry);
}
