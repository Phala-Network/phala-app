// Chat for the web as an app of its own in .nsh/chat: another identifier and
// no desktop-only native module. NSH ships only files inside an app's directory,
// so the shared sources and icons are copied there.
//
// Alone it is the demo. With --service <file>, the settings of a service, it is the
// real app: without the demo's folder, so nothing of it can be in the build, and
// with what chat-web/build.mjs made. `instances` in the settings, such as ["*.example.com"],
// names the hosts of the service's instances besides `address`: the page reaches no others.
// It also writes `_headers`, what the web server must send with the build, in the format
// that Cloudflare Pages reads from the served folder: `! Name` takes back what a rule above set.
import { cp, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

/** The frames for what a model wrote. Each has a policy of its own, in the file. */
const FRAMES = ["frame", "run"].map((name) => `src/nsh/chat/preview/${name}.html`);

/** NSH's strict policy (website/docs/web.md there) for a page that reaches these hosts, is in nobody's frame and uses the microphone. */
function headers(hosts, list, frames) {
  const reached = hosts.flatMap(({ host, schemes }) => schemes.map((scheme) => `${scheme}://${host}:*`));
  const policy = [
    "default-src 'self'", "script-src 'self' 'wasm-unsafe-eval'", "style-src 'self'", "img-src 'self' blob: data:", `connect-src 'self' ${reached.join(" ")}`,
    // Firefox saves a file through a frame, and `FRAMES` are files of the app.
    "frame-src 'self' blob:", "object-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
  ];
  const features = ["camera", "display-capture", "geolocation", "midi", "payment", "serial", "usb"].map((name) => `${name}=()`);
  const rules = {
    "/*": {
      "Content-Security-Policy": policy.join("; "), "Permissions-Policy": [...features, "microphone=(self)"].join(", "),
      "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
    },
    // They name the files of the newest version.
    "/": { "Cache-Control": "no-cache" }, "/index.html": { "Cache-Control": "no-cache" }, "/manifest.webmanifest": { "Cache-Control": "no-cache" },
    // In place of the page's. Even opened alone they have no origin, and in Chromium no connection of any kind.
    ...Object.fromEntries(frames.map(({ place, policy }) => [place, {
      "! Content-Security-Policy": "", "! Permissions-Policy": "",
      "Content-Security-Policy": `${policy}; sandbox allow-scripts; frame-ancestors 'self'`,
      "Permissions-Policy": [...features, "microphone=()"].join(", "), "Connection-Allowlist": "();webrtc=block", "X-DNS-Prefetch-Control": "off",
      // A kept copy would have the headers of its time.
      "Cache-Control": "no-store",
    }])),
    // An old one would hide that a release was withdrawn.
    ...(list && { [`${new URL(list).pathname.replace(/\/*$/, "")}/metadata/timestamp.json`]: { "Cache-Control": "no-store" } }),
  };
  return Object.entries(rules).map(([place, lines]) => `${place}\n${Object.entries(lines).map(([name, value]) => value ? `  ${name}: ${value}\n` : `  ${name}\n`).join("")}`).join("\n");
}

const root = path.resolve(import.meta.dirname, "..");
const app = path.join(root, ".nsh/chat");
const { values: { service } } = parseArgs({ options: { service: { type: "string" } } });
await rm(app, { recursive: true, force: true });
await mkdir(app, { recursive: true });
const PDFJS = "node_modules/pdfjs-dist";
for (const source of ["src/nsh", "src/shared", "node_modules/@lobehub/icons-static-svg", "node_modules/@mermaid-js/tiny"]) {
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
await rename(path.join(app, "src/nsh/chat/app/nsh.json"), path.join(app, "nsh.json"));
const { compilerOptions } = JSON.parse(await readFile(path.join(root, "src/nsh/tsconfig.json"), "utf8"));
await writeFile(path.join(app, "tsconfig.json"), JSON.stringify({
  extends: "./.nsh/tsconfig.json", compilerOptions, include: ["*.tsx", "src/nsh/chat/**/*"],
}));
const chat = path.join(app, "src/nsh/chat");
if (service) {
  const settings = JSON.parse(await readFile(service, "utf8"));
  // The page may reach nothing else: the service, the list of releases, the sign-ins, and the certificates that the verifier checks the hardware with.
  const { instances = [], ...real } = settings;
  const address = instances.find((host) => !/^(\*\.)?[a-z0-9.-]+$/i.test(host));
  if (address !== undefined) throw new Error(`\`instances\` names hosts, without https:// or a port: ${address}`);
  const { releases } = real;
  const reached = [real.address, ...(releases.url ? [releases.url] : []), ...Object.values(real.signIn).flatMap(({ token, account, key }) => key ? [token, account, key] : [token, account])];
  const manifest = path.join(app, "nsh.json");
  const declared = JSON.parse(await readFile(manifest, "utf8"));
  declared.capabilities.network = {
    http: [
      ...[...new Set([...reached.map((address) => new URL(address).origin), "https://pccs.phala.network"])]
        .map((origin) => new URL(origin)).map(({ protocol, hostname }) => ({ host: hostname, schemes: [protocol.slice(0, -1)] })),
      ...instances.map((host) => ({ host, schemes: ["https"] })),
    ],
  };
  await writeFile(manifest, JSON.stringify(declared));
  await writeFile(path.join(app, "_headers"), headers(declared.capabilities.network.http, releases.url, await Promise.all(FRAMES.map(async (file) => ({
    // A build adds a hash to the name.
    place: `/assets/${file.replace(/html$/, "*")}`, policy: /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(await readFile(path.join(root, file), "utf8"))[1],
  })))));
  // Its tests use the demo's samples.
  await rm(path.join(chat, "demo"), { recursive: true });
  for (const file of await readdir(chat, { recursive: true })) if (/\.test\.tsx?$/.test(file)) await rm(path.join(chat, file));
  await writeFile(path.join(app, "App.tsx"), `import { startWeb } from "./src/nsh/chat/app/App";\nvoid startWeb(${JSON.stringify(real)});\n`);
} else await writeFile(path.join(app, "App.tsx"), 'import "./src/nsh/chat/demo/App";\n');
console.log(app);
