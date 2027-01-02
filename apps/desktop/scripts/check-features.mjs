// Builds each target's entry and fails unless it bundles exactly the features
// listed in features.json. The source map of a bundle names every module in it.
// "desktop" is also the web UI that the desktop app's service hosts.
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { selectFeatures } from "./chat-features.mjs";
import targets from "./features.json" with { type: "json" };

const root = path.resolve(import.meta.dirname, "..");
const nsh = process.env.NSH_BIN || "nsh";

/** Whatever is neither shared nor chat belongs to the proxy, so a new file counts until it is listed here. */
const SHARED = [/^src\/nsh\/(ui\/|theme\.json$|(count-text|device-choice|download|language)\.ts$)/, /^src\/nsh\/assets\/service-/, /^src\/shared\/(contracts(\.generated)?|lib\/intl)\.ts$/, /^node_modules\/@lobehub\/icons-static-svg\//, /^src\/phone\//];
const featureOf = (module) => SHARED.some((shared) => shared.test(module)) ? undefined
  : /^src\/nsh\/chat\/(beside|DocumentsSheet|engine\/(documents|rewrite)|preview\/(DocumentEditor|writing)|documents\/docx)\.tsx?$/.test(module) ? "documents"
  : /^src\/nsh\/chat\/(Folder(Place|Settings)|folder-choice|engine\/folder-(read|text)|package\/with-folder-(read|ui))\.tsx?$/.test(module) ? "folder-read"
  : /^src\/nsh\/chat\/(FolderQuestion|FolderMode|created-files|engine\/folder-create|package\/with-folder-create(-ui)?)\.tsx?$/.test(module) ? "folder-create"
  : /^src\/nsh\/chat\/(FolderChange|Rewind|engine\/folder-edit|package\/with-folder-edit(-ui)?)\.tsx?$/.test(module) ? "folder-edit"
  : /^src\/nsh\/chat\/(engine\/folder-move|package\/with-folder-move)\.ts$/.test(module) ? "folder-move"
  : /^src\/nsh\/chat\/(ComputerSettings|engine\/computer|service\/run-file)\.tsx?$/.test(module) ? "computer"
  : /^src\/nsh\/chat\/(Ask|ask-)/.test(module) ? "quick window"
  : /^(src\/nsh\/chat|node_modules\/(katex|pdfjs-dist|@mermaid-js))\//.test(module) ? "chat" : "proxy";
const STAGED = /^\.nsh\/(chat|phone|phone-service|share|desktop|desktop-read|desktop-create|desktop-edit|desktop-move)\//;
const PROXY_WORDS = /\bproxy\b|local api|coding agent|background service|codex/i;

await mkdir(path.join(root, ".nsh"), { recursive: true });
const service = path.join(root, ".nsh/phone-service.json");
await writeFile(service, JSON.stringify({ addresses: ["https://chat.example.com"], releases: { service: [], gateway: [] } }));
execFileSync(process.execPath, ["tests/chat/native/stage-desktop.mjs", service], { cwd: root, stdio: "inherit" });
execFileSync(process.execPath, ["tests/chat/native/stage-desktop.mjs", service, "--folder-read"], { cwd: root, stdio: "inherit" });
execFileSync(process.execPath, ["tests/chat/native/stage-desktop.mjs", service, "--folder-create"], { cwd: root, stdio: "inherit" });
execFileSync(process.execPath, ["tests/chat/native/stage-desktop.mjs", service, "--folder-edit"], { cwd: root, stdio: "inherit" });
execFileSync(process.execPath, ["tests/chat/native/stage-desktop.mjs", service, "--folder-move"], { cwd: root, stdio: "inherit" });
execFileSync(process.execPath, ["scripts/stage-phone.mjs", "--service", service], { cwd: root, stdio: "ignore" });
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
async function check(target, { entry, features, without }) {
  if (entry === targets.web.entry && !features.includes("documents") && !features.includes("computer")) {
    execFileSync(nsh, ["test", "src/nsh/chat/package/reader.test.ts"], { cwd: path.join(root, path.dirname(entry)), stdio: "inherit" });
  }
  if (target.startsWith("desktop") || target.startsWith("phone")) {
    const directory = entry.startsWith(".nsh/") ? path.dirname(entry) : ".";
    const manifest = JSON.parse(await readFile(path.join(root, directory, "nsh.json"), "utf8"));
    const enabled = manifest.dependencies?.["chat-host"]?.features ?? [];
    for (const batch of ["folder-read", "folder-create", "folder-edit", "folder-move"]) {
      if (enabled.includes(batch) !== features.includes(batch)) failures.push(`${target}: ${batch} differs between Rust and the renderer`);
    }
  }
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
    if (features.includes("chat") && target !== "share") {
      for (const name of ["records", "stored", "document-backup"]) {
        if (!modules.includes(`src/nsh/chat/engine/${name}.ts`)) failures.push(`${target}: missing reader ${name}`);
      }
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
    const { size } = await stat(path.join(out, "bundle.js"));
    console.log(`${target}: ${features.join(", ")} (${modules.length} modules, ${size} bytes)`);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}
for (const [target, settings] of Object.entries(targets)) await check(target, settings);

// Cargo's resolved dependencies, including any default features. cap-std itself
// can also be used indirectly by NSH, so inspect the host's direct edges.
for (const batch of [undefined, "folder-read", "folder-create", "folder-edit", "folder-move"]) {
  const read = Boolean(batch);
  const tree = execFileSync("cargo", ["tree", "--locked", "--manifest-path", "ext/chat-host/Cargo.toml", "--edges", "normal", "--prefix", "none", "--depth", "1", ...(batch ? ["--features", batch] : [])], { cwd: root, encoding: "utf8" });
  const crates = tree.split("\n").map((line) => line.split(" ")[0]);
  if (crates.includes("trash") !== (batch === "folder-edit" || batch === "folder-move")) failures.push(`chat-host: unexpected trash selection for ${batch}`);
  if (crates.includes("rust_xlsxwriter") !== (batch === "folder-create" || batch === "folder-edit" || batch === "folder-move")) failures.push(`chat-host: unexpected XLSX writer for ${batch}`);
  for (const name of ["rfd", "cap-std", "cap-fs-ext"]) {
    if (crates.includes(name) !== read) failures.push(`chat-host: unexpected ${name} selection for folder-read=${read}`);
  }
}

// Exercise both independent omissions even while every release still includes both.
const web = path.join(root, path.dirname(targets.web.entry));
try {
  for (const features of [["chat"], ["chat", "documents"], ["chat", "computer"], ["chat", "documents", "computer"]]) {
    if (features.join() === targets.web.features.join()) continue;
    await selectFeatures(web, "web", features);
    await check("web variant", { ...targets.web, features });
  }
  // The screens of a folder beside the computer, with sample folders: this copy has no native module.
  await selectFeatures(web, "desktop-folder-read", ["chat", "documents", "computer", "folder-read"]);
  execFileSync(nsh, ["test", "src/nsh/chat/package/folder-ui.test.ts", "src/nsh/chat/package/folder-choice.test.ts"], { cwd: web, stdio: "inherit" });
  await selectFeatures(web, "desktop-folder-create", ["chat", "documents", "computer", "folder-read", "folder-create"]);
  execFileSync(nsh, ["test", "src/nsh/chat/package/folder-create-ui.test.ts"], { cwd: web, stdio: "inherit" });
  await selectFeatures(web, "desktop-folder-edit", ["chat", "documents", "computer", "folder-read", "folder-create", "folder-edit"]);
  // Without moves the last one only looks that nothing is said of them.
  execFileSync(nsh, ["test", "src/nsh/chat/package/folder-edit-ui.test.ts", "src/nsh/chat/package/folder-move-ui.test.ts"], { cwd: web, stdio: "inherit" });
  await selectFeatures(web, "desktop-folder-move", ["chat", "documents", "computer", "folder-read", "folder-create", "folder-edit", "folder-move"]);
  execFileSync(nsh, ["test", "src/nsh/chat/package/folder-move-ui.test.ts"], { cwd: web, stdio: "inherit" });
} finally {
  await selectFeatures(web, "web");
}
if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
