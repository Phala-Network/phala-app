// Makes the native test app in .nsh/chat-native: node stage.mjs <service.json>
// With the settings that name a signed list, `serve.mjs .nsh/run 8123` has to serve it.
import { cp, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { manifestFor } from "./modules.mjs";

const root = path.resolve(import.meta.dirname, "../../..");
const app = path.join(root, ".nsh/chat-native");
const [service] = process.argv.slice(2);
execFileSync("node", [path.join(root, "scripts/stage-chat.mjs"), "--service", service]);
await rm(app, { recursive: true, force: true });
await rename(path.join(root, ".nsh/chat"), app);
for (const file of ["App.tsx", "Keys.tsx", "Sent.ts", "../leaks.ts", "native.test.ts"]) await cp(path.join(import.meta.dirname, file), path.join(app, path.basename(file)));
await cp(service, path.join(app, "service.json"));
// The web's own parts need what only a page has.
for (const file of ["app/App.tsx", "service/platform-web.ts", "sign-in-web.ts"]) await rm(path.join(app, "src/nsh/chat", file));
const manifest = path.join(app, "nsh.json");
const { web, ...declared } = JSON.parse(await readFile(manifest, "utf8"));
await writeFile(manifest, JSON.stringify({
  ...declared, id: "com.phala.app.test", dependencies: (await manifestFor(app, true)).dependencies,
}));
