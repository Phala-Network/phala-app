import { execFileSync } from "node:child_process";
import { cp, mkdtemp, rm, stat } from "node:fs/promises";
import path from "node:path";
import semver from "semver";
import { desktopTargets } from "./release-artifacts.mjs";

// The macOS update package for 0.17.0 and earlier. This file goes when those no
// longer need to update: see "Support for 0.17.0 and earlier" in docs/distribution.md.

const root = path.resolve(import.meta.dirname, "..");

// The feed targets a release must have. 0.17.0 and earlier have one macOS package,
// and their feeds can be published again.
export const requiredTargets = (version) =>
  desktopTargets.filter((target) => target !== "darwin-aarch64-phala" || semver.gt(version, "0.17.0"));

// Packs and signs the finished `app` again as `<renamed>.tar.gz`. A bundle's
// signature and notarization ticket do not cover its folder's name.
export async function packageRenamedApp({ directory, app, renamed, version, env }) {
  const scratch = await mkdtemp(path.join(directory, ".renamed-"));
  try {
    await cp(path.join(directory, app), path.join(scratch, renamed), { recursive: true, verbatimSymlinks: true });
    const archive = path.join(directory, `${renamed}.tar.gz`);
    // COPYFILE_DISABLE keeps macOS tar from adding `._` files, which break the signature.
    execFileSync("tar", ["-czf", archive, "-C", scratch, renamed], {
      env: { ...env, COPYFILE_DISABLE: "1" }, stdio: "inherit",
    });
    execFileSync(process.execPath, [
      "node_modules/@tauri-apps/cli/tauri.js", "signer", "sign", "--app-version", version, archive,
    ], { cwd: root, env, stdio: "inherit" });
    if (!(await stat(`${archive}.sig`)).size) throw new Error(`Missing signature for ${archive}`);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
