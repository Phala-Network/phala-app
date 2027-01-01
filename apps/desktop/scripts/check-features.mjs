// Builds each target's entry and fails unless it bundles exactly the features
// listed in features.json. The source map of a bundle names every module in it.
// "desktop" is also the web UI that the desktop app's service hosts.
//   check-features.mjs --packed <target> <file or folder>...
// looks at finished programs instead, as nsh-package.mjs does with each package: what is
// written in Rust is in no source map.
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const targets = JSON.parse(await readFile(path.join(import.meta.dirname, "features.json"), "utf8"));
const nsh = process.env.NSH_BIN || "nsh";

/** Texts that the native side of Chat cannot do without, each from another part of it: the module
 *  of its channel, the one of its key store, the app's calls for it, and the background service's. */
const NATIVE_CHAT = ["ChatChannel", "ChatValues", "chat_remove_payer", "finish_chat_login"];

const [packed, packedTarget, ...places] = process.argv.slice(2);
if (packed === "--packed") {
  const files = (await Promise.all(places.map(async (place) => (await stat(place)).isDirectory()
    ? (await readdir(place, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name)) : [place]))).flat();
  const wanted = targets[packedTarget].features.includes("chat");
  const found = new Map(NATIVE_CHAT.map((text) => [text, []]));
  for (const file of files) {
    const content = await readFile(file);
    for (const [text, where] of found) if (content.includes(text)) where.push(path.basename(file));
  }
  const wrong = [...found].filter(([, where]) => wanted !== where.length > 0);
  if (!files.length || wrong.length) {
    for (const [text, where] of wrong) console.error(wanted ? `${packedTarget}: no program has "${text}"` : `${packedTarget}: "${text}" is in ${where.join(", ")}`);
    console.error(`${packedTarget}: the packed programs ${wanted ? "lack the native side of Chat" : "have something of Chat"}`);
    process.exit(1);
  }
  console.log(`${packedTarget}: ${files.length} packed programs ${wanted ? "with" : "without"} the native side of Chat`);
  process.exit(0);
}

/** Whatever is neither shared nor chat belongs to the proxy, so a new file counts until it is listed here. */
const SHARED = [/^src\/nsh\/(ui\/|theme\.json$|(count-text|device-choice|download|language|product)\.ts$)/, /^src\/nsh\/assets\/(service-|ath-maas|paddlepaddle)/, /^src\/shared\/(contracts(\.generated)?|lib\/intl)\.ts$/, /^node_modules\/@lobehub\/icons-static-svg\//, /^src\/phone\//];
const featureOf = (module) => SHARED.some((shared) => shared.test(module)) ? undefined
  : /^src\/nsh\/chat\/(Ask|ask-)/.test(module) ? "quick window"
  : /^(src\/nsh\/chat|node_modules\/(katex|pdfjs-dist|@mermaid-js))\//.test(module) ? "chat" : "proxy";
const STAGED = /^\.nsh\/(chat|phone|phone-service|share)\//;
const PROXY_WORDS = /\bproxy\b|local api|coding agent|background service|codex/i;

const service = path.join(root, ".nsh/phone-service.json");
await writeFile(service, JSON.stringify({ addresses: ["https://chat.example.com"], releases: { service: [], gateway: [] } }));
execFileSync(process.execPath, ["scripts/stage-phone.mjs", "--service", service], { cwd: root, stdio: "ignore" });
execFileSync(process.execPath, ["scripts/chat-entry.mjs", service], { cwd: root, stdio: "ignore" });
// After it, as both stage the web app, which is checked here without a service.
execFileSync(process.execPath, ["scripts/stage-phone.mjs"], { cwd: root, stdio: "ignore" });
const sample = path.join(root, ".nsh/share.json");
await writeFile(sample, JSON.stringify({ services: ["https://chat.example.com"] }));
execFileSync(process.execPath, ["scripts/stage-share.mjs", sample], { cwd: root, stdio: "ignore" });
// What chat-web/build.mjs makes for the page, which only takes their addresses.
const made = path.join(root, ".nsh/share/src/nsh/chat/service/web");
await mkdir(made, { recursive: true });
for (const name of ["colors.js", "colors.wasm", "colors-licenses.txt", "syntaxes.bin"]) await writeFile(path.join(made, name), "");
const failures = [];
const { entry: released } = JSON.parse(await readFile(path.join(root, "nsh.json"), "utf8"));
if (released !== targets.desktop.entry) failures.push(`releases build ${released}, not the entry checked here`);
for (const [target, { entry, features, without }] of Object.entries(targets)) {
  const out = await mkdtemp(path.join(root, ".nsh/features-"));
  try {
    execFileSync(nsh, ["build", entry, "--out", out], { cwd: root, stdio: ["ignore", "ignore", "inherit"] });
    const { sources } = JSON.parse(await readFile(path.join(out, "bundle.js.map"), "utf8"));
    // The map names them from the entry's directory; the staged app is a copy of this one. Entries belong to no feature.
    const modules = sources.map((module) => path.join(path.dirname(entry), module).replace(STAGED, "")).filter((module) => !/^(src\/nsh\/)?App(WithChat)?\.tsx$/.test(module));
    for (const module of modules) {
      const feature = featureOf(module);
      if (feature && !features.includes(feature)) failures.push(`${target}: ${module} belongs to "${feature}"`);
    }
    // Releases have no sample data, and the page for strangers has nothing of an account.
    if (without) for (const module of modules) if (new RegExp(without).test(module)) failures.push(`${target}: ${module} has no place here`);
    for (const feature of features) {
      if (!modules.some((module) => featureOf(module) === feature)) failures.push(`${target}: nothing of "${feature}" is bundled`);
    }
    if (!features.includes("proxy")) {
      const word = PROXY_WORDS.exec(await readFile(path.join(out, "bundle.js"), "utf8"));
      if (word) failures.push(`${target}: the bundle says "${word[0]}"`);
      const manifest = JSON.parse(await readFile(path.join(root, path.dirname(entry), "nsh.json"), "utf8"));
      if (Object.keys(manifest.dependencies ?? {}).some((name) => !["chat-host", "nsh-extra", "nsh-oauth2", "pdf-reader", "phone-host"].includes(name))) failures.push(`${target}: other native modules are linked`);
    }
    console.log(`${target}: ${features.join(", ")} (${modules.length} modules)`);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}
if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
