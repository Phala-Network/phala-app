// The phone app in .nsh/chat-pilot: the shared Chat staged as for the pilot, with
// the phone's own entry, settings and native module.
import { cp } from "node:fs/promises";
import path from "node:path";
import "./stage-chat-pilot.mjs";

const root = path.resolve(import.meta.dirname, "..");
const app = path.join(root, ".nsh/chat-pilot");
for (const file of ["App.tsx", "nsh.json"]) await cp(path.join(root, "phone", file), path.join(app, file));
for (const file of ["channel.ts", "files.ts", "storage.ts"]) await cp(path.join(root, "ext/phone-host", file), path.join(app, "src/phone", file));
