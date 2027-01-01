import { execFileSync } from "node:child_process";
import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { binaries } from "./distribution.mjs";
import { trialPrograms } from "./stage-trial.mjs";
import { aliasLinks, buildLinuxPackages, packagedUnit } from "./package-linux.mjs";

const root = path.resolve(import.meta.dirname, "..");
const released = "private-ai-proxy-desktop";
// The app's identifier through 0.17.0, which its directory keeps: Open at Login
// entries start the app there.
const previous = "org.dstack.private-ai-proxy";

// For launchers pinned and default link handlers chosen in 0.17.0 and earlier.
// Hidden from menus. Without StartupWMClass, windows belong to the new entry.
async function previousEntry(directory, installed) {
  const renamed = path.join(directory, `${previous}.desktop`);
  await writeFile(renamed, `${installed.replace(/^StartupWMClass=.*\n/m, "").trimEnd()}\nNoDisplay=true\n`);
  return { src: renamed, dst: `/usr/share/applications/${previous}.desktop` };
}

async function desktopUnit(directory) {
  const unit = path.join(directory, "private-ai-proxy.service");
  const service = await readFile(path.join(root, "src-tauri/installer/private-ai-proxy.service"), "utf8");
  await writeFile(unit, service.replace("ExecStart=/usr/libexec/private-ai-proxy/", "ExecStart=/usr/bin/"));
  return unit;
}

/** `trial` is the name of the Chat trial's package, folder and command. */
export async function packageLinux({ directory, executable, identifier, version, env, updater, sidecars, output, trial }) {
  const triple = { x64: "x86_64-unknown-linux-gnu", arm64: "aarch64-unknown-linux-gnu" }[process.arch];
  if (!triple) throw new Error("Unsupported Linux architecture");
  // The runner resolves its symlink and opens nsh/ next to its real executable.
  const folder = trial ?? previous;
  const desktop = trial ?? released;
  const prefix = `/usr/lib/${folder}`;
  const launcher = path.join(directory, `${identifier}.desktop`);
  const entry = await readFile(launcher, "utf8");
  if (!entry.includes(`
Exec=${executable}`)) throw new Error("Unexpected NSH desktop launcher");
  const installed = entry.replace(`
Exec=${executable}`, `
Exec=${desktop}`);
  await writeFile(launcher, installed);
  // The trial has one entry and one command. Nothing starts it at login.
  const commands = trial ? [desktop] : [desktop, ...binaries];
  const programs = trial ? trialPrograms : binaries;
  const contents = [
    { src: path.join(directory, executable), dst: `${prefix}/${desktop}`, file_info: { mode: 0o755 } },
    { src: path.join(directory, "nsh"), dst: `${prefix}/nsh` },
    { src: launcher, dst: `/usr/share/applications/${identifier}.desktop` },
    ...(trial ? [] : [await previousEntry(directory, installed)]),
    { src: path.join(directory, `${identifier}.png`), dst: `/usr/share/pixmaps/${identifier}.png` },
    ...commands.map((name) => ({
      src: `../lib/${folder}/${name}`, dst: `/usr/bin/${name}`, type: "symlink",
    })),
    ...programs.map((name) => ({
      src: path.join(sidecars, `${name}-${triple}`),
      dst: `${prefix}/${name}`,
      file_info: { mode: 0o755 },
    })),
    ...(trial ? [] : [...aliasLinks, packagedUnit(await desktopUnit(directory))]),
  ];
  const packages = await buildLinuxPackages({
    kind: trial ? "trial" : "desktop", version, arch: process.arch, contents, output,
  });
  if (updater) {
    for (const file of packages.filter((item) => /.(deb|rpm)$/.test(item))) {
      execFileSync(process.execPath, [
        "node_modules/@tauri-apps/cli/tauri.js", "signer", "sign", "--app-version", version, file,
      ], { cwd: root, env, stdio: "inherit" });
      if (!(await stat(`${file}.sig`)).size) throw new Error(`Missing signature for ${file}`);
    }
  }
  return packages;
}
