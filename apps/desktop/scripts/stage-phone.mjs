// The phone app in .nsh/chat-pilot: the shared Chat staged as for the pilot, with
// the phone's own entry, settings and native module. It is a test build, beside
// the real app on a phone: `phone/nsh.json` has the one id that all others extend.
import { cp, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import "./stage-chat-pilot.mjs";

const root = path.resolve(import.meta.dirname, "..");
const app = path.join(root, ".nsh/chat-pilot");
const settings = JSON.parse(await readFile(path.join(root, "phone/nsh.json"), "utf8"));
await writeFile(path.join(app, "nsh.json"), JSON.stringify({ ...settings, id: `${settings.id}.test`, name: `${settings.name} Test` }, null, 2));
for (const file of ["App.tsx", "device.ts"]) await cp(path.join(root, "phone", file), path.join(app, file));
for (const file of ["channel.ts", "files.ts", "storage.ts"]) await cp(path.join(root, "ext/phone-host", file), path.join(app, "src/phone", file));
