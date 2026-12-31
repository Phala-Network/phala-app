// The page that shows shared chats, as an app of its own in .nsh/share:
//
//   node scripts/stage-share.mjs <settings.json>
//
// The settings: `services`, the addresses of the chat service's instances, and
// `report`, the mail address for reports. Without one the page has no button for it.
// The service's setting `share_page` is the origin that serves this build. It must be
// a host of its own, not one below the web app's. `_headers` and `404.html` are as in stage-chat.mjs.
import { cp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { NOT_FOUND, webHeaders } from "./web-headers.mjs";

const root = path.resolve(import.meta.dirname, "..");
const app = path.join(root, ".nsh/share");
const { services, report } = JSON.parse(await readFile(process.argv[2], "utf8"));
if (!Array.isArray(services) || !services.length) throw new Error("`services` names at least one address.");
if (report !== undefined && !/^[^\s@?&]+@[^\s@?&]+$/.test(report)) throw new Error("`report` is a mail address.");
await rm(app, { recursive: true, force: true });
await mkdir(app, { recursive: true });
for (const source of ["src/nsh", "src/shared", "node_modules/@lobehub/icons-static-svg"]) {
  await cp(path.join(root, source), path.join(app, source), {
    recursive: true, filter: (file) => ![".nsh", "tsconfig.json"].includes(path.basename(file)) && !/\.test\.tsx?$/.test(file),
  });
}
const page = path.join(app, "src/nsh/chat/share/page");
// Moved, not copied: NSH reads the nsh.json nearest to the entry.
const manifest = path.join(app, "nsh.json");
await rename(path.join(page, "nsh.json"), manifest);
const declared = JSON.parse(await readFile(manifest, "utf8"));
const hosts = [...new Set(services.map((address) => new URL(address).origin))].map((origin) => new URL(origin))
  .map(({ protocol, hostname }) => ({ host: hostname, schemes: [protocol.slice(0, -1)] }));
declared.capabilities.network = { http: hosts.map((host) => ({ ...host, methods: ["GET"], pathPrefix: "/v1/shares/" })) };
await writeFile(manifest, JSON.stringify(declared));
await writeFile(path.join(app, "404.html"), NOT_FOUND);
await writeFile(path.join(app, "_headers"), webHeaders({ hosts, rules: { "/*": { "X-Robots-Tag": "noindex, nofollow" } } }));
const { compilerOptions } = JSON.parse(await readFile(path.join(root, "src/nsh/tsconfig.json"), "utf8"));
await writeFile(path.join(app, "tsconfig.json"), JSON.stringify({ extends: "./.nsh/tsconfig.json", compilerOptions, include: ["*.tsx", "src/nsh/chat/share/page/**/*"] }));
await writeFile(path.join(app, "App.tsx"), `import { startShare } from "./src/nsh/chat/share/page/App";\nvoid startShare(${JSON.stringify({ services, report })});\n`);
console.log(app);
