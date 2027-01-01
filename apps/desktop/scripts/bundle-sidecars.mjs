import { chmod, copyFile, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  binaryPackages,
  distribution,
  MAC_APP_STORE_DISTRIBUTION,
  MAC_APP_STORE_SIDECARS,
  runtimeBuildVersion,
  sidecarDirectory,
  TRIAL_DISTRIBUTION,
} from "./distribution.mjs";
import { assertWebBundle } from "./package-cli.mjs";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const debug = process.argv.includes("--debug");
const trial = distribution() === TRIAL_DISTRIBUTION;
// Releases have no Chat yet, and so no PDF reader.
const withChat = trial || process.argv.includes("--with-chat");
const profile = debug ? "debug" : "release";
const cargo = process.env.CARGO ?? "cargo";
const rustc = process.env.RUSTC ?? "rustc";
const buildVersion = runtimeBuildVersion();
const buildEnv = {
  ...process.env,
  ...(path.isAbsolute(cargo) ? { PATH: `${path.dirname(cargo)}${path.delimiter}${process.env.PATH ?? ""}` } : {}),
  ...(buildVersion ? { PAP_BUILD_VERSION: buildVersion } : {}),
};
const rustcOutput = execFileSync(rustc, ["-vV"], { cwd: appRoot, encoding: "utf8", env: buildEnv });
const explicitTarget = process.env.PAP_BUILD_TARGET?.trim();
const targetTriple = explicitTarget || rustcOutput.match(/^host: (.+)$/m)?.[1];
if (!targetTriple) {
  throw new Error("Cannot determine the Rust host target triple");
}

const { target_directory: sharedTarget } = JSON.parse(execFileSync(cargo, [
  "metadata", "--no-deps", "--format-version", "1",
], { cwd: appRoot, env: buildEnv, encoding: "utf8" }));
// The programs of both have the same names, so neither may find those of the other.
const targetDirectory = trial ? path.join(sharedTarget, "trial") : sharedTarget;
const destinationDir = sidecarDirectory(distribution());
await rm(destinationDir, { recursive: true, force: true });
await mkdir(destinationDir, { recursive: true });

// Executables bundled with the native app. The helper remains a console
// process so credential commands work on Windows.
const appStore = distribution() === MAC_APP_STORE_DISTRIBUTION;
const sidecars = Object.entries(binaryPackages)
  .filter(([name]) => !appStore || MAC_APP_STORE_SIDECARS.includes(name));
// The service embeds the browser UI; the App Store build and the trial omit it.
if (!appStore && !trial) {
  // Node refuses to spawn Windows .cmd shims without a shell (CVE-2024-27980).
  // The arguments are constant, so running npm through the shell is safe.
  execFileSync("npm", ["run", "build:web"], {
    cwd: appRoot,
    env: buildEnv,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  await assertWebBundle();
}

if (withChat) sidecars.push(["phala-pdf-reader", "pdf-reader"]);
for (const [name, packageName] of sidecars) {
  const buildArgs = ["build", "--locked", "--package", packageName, "--bin", name];
  if (name === "phala-pdf-reader") {
    // A crate of its own, so that nothing of it is in the other programs.
    buildArgs.push("--manifest-path", "ext/pdf-reader/Cargo.toml", "--target-dir", targetDirectory,
      "--no-default-features", "--features", appStore ? "program,mac-app-store" : "program");
  } else if (appStore) {
    // Replacing the default features drops the CLI package's web UI.
    buildArgs.push("--no-default-features", "--features", "mac-app-store");
  } else if (trial) {
    buildArgs.push("--no-default-features", "--features", name === "private-ai-proxy-helper" ? "trial" : "trial,chat");
  } else if (withChat && name !== "private-ai-proxy-helper") {
    buildArgs.push("--features", "chat");
  }
  if (trial && name !== "phala-pdf-reader") buildArgs.push("--target-dir", targetDirectory);
  if (explicitTarget) buildArgs.push("--target", targetTriple);
  if (!debug) buildArgs.push("--release");
  const build = spawnSync(cargo, buildArgs, { cwd: appRoot, env: buildEnv, stdio: "inherit" });
  if (build.error) throw build.error;
  if (build.status !== 0) throw new Error(`cargo build ${name} (${targetTriple}) failed: ${build.status ?? "unknown"}`);
  const executable = process.platform === "win32" ? `${name}.exe` : name;
  const source = path.join(targetDirectory, ...(explicitTarget ? [targetTriple] : []), profile, executable);
  const destination = path.join(destinationDir, `${name}-${targetTriple}${process.platform === "win32" ? ".exe" : ""}`);
  const scratch = await mkdtemp(path.join(destinationDir, ".stage-"));
  try {
    const staged = path.join(scratch, executable);
    await copyFile(source, staged);
    if (process.platform !== "win32") await chmod(staged, 0o755);
    await rename(staged, destination);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  console.log(`Bundled ${destination}`);
}
