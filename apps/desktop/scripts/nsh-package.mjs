import { execFileSync } from "node:child_process";
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  MAC_APP_STORE_DISTRIBUTION, MACOS_TARGET, runtimeBuildVersion,
  sidecarDirectory, takeDistributionArgument, TRIAL_DISTRIBUTION,
} from "./distribution.mjs";
import { versionRelease } from "./release-channel.mjs";
import { releaseConfig } from "./release-config.mjs";
import { stageProject, stageStoreProject } from "./package-app-store.mjs";
import { parseService, stageTrialProject, trialBundle, trialVersion, variant } from "./stage-trial.mjs";
import { packageLinux } from "./nsh-linux.mjs";
import { checkAuditedCrates, useAuditedCrates } from "./package-crates.mjs";
import { packageRenamedApp } from "./macos-update.mjs";

const root = path.resolve(import.meta.dirname, "..");
const crates = path.join(root, "packaging/nsh/Cargo.lock");
const readConfig = async (file) => JSON.parse(await readFile(path.join(root, "src-tauri", file), "utf8"));
const config = await readConfig("tauri.conf.json");
const { productName } = config;
const { args, distribution } = takeDistributionArgument(process.argv.slice(2));
const { values } = parseArgs({ args, options: {
  target: { type: "string", short: "t" },
  bundles: { type: "string", short: "b" },
  service: { type: "string" },
} });
const store = distribution === MAC_APP_STORE_DISTRIBUTION;
const trial = distribution === TRIAL_DISTRIBUTION;
const { identifier } = store ? await readConfig("tauri.appstore.conf.json") : trial ? variant : config;
const version = trial ? trialVersion(config.version) : config.version;
// Tauri and the Linux packages call the NSH runner this.
const desktop = trial ? variant.slug : "private-ai-proxy-desktop";
const sidecars = sidecarDirectory(distribution);
const platform = { darwin: "macos", win32: "windows", linux: "linux" }[process.platform];
const requested = values.target ?? process.env.PAP_BUILD_TARGET?.trim();
const target = store ? MACOS_TARGET : requested;
const formats = store ? "app" : { macos: "app,dmg", windows: "nsis", linux: "deb,rpm" }[platform];
const bundles = values.bundles ?? formats;
if (!platform || (store && platform !== "macos")) throw new Error(`Unsupported ${distribution} platform ${process.platform}`);
if (requested && (platform !== "macos" || requested !== MACOS_TARGET)) {
  throw new Error(`Unsupported ${distribution} build target ${requested}`);
}
if (bundles !== formats && !(platform === "macos" && bundles === "app")) throw new Error(`Expected --bundles ${formats}`);
if (trial !== Boolean(values.service)) throw new Error("--service names the settings of the chat service, for the trial alone");
// Before the long part: a build without them is of no use.
if (trial) parseService(await readFile(values.service, "utf8"));
const { channel } = versionRelease(config.version);
const release = releaseConfig(distribution);
if (store && channel !== "stable") throw new Error("Mac App Store builds require a stable version");
if (process.env.RELEASE_CHANNEL && process.env.RELEASE_CHANNEL !== channel) throw new Error("Release channel differs from the package version");
if (!store && process.env.RELEASE_CHANNEL && !release.plugins?.updater) throw new Error("Direct releases require updater configuration");
const env = {
  ...process.env,
  PAP_DISTRIBUTION: distribution,
  PAP_BUILD_TARGET: target || "",
  PAP_BUILD_VERSION: runtimeBuildVersion() ?? version,
  ...(platform === "macos" ? { MACOSX_DEPLOYMENT_TARGET: "14.0" } : {}),
};
const manifest = JSON.parse(await readFile(path.join(root, "nsh.json"), "utf8"));
const host = manifest.dependencies?.["pap-host"];
if (!host?.path || (host.targets && !host.targets.includes(platform))) throw new Error("Missing native pap-host dependency for this platform");
if (manifest.updater) throw new Error("PAP distributes updates through its signed desktop feeds");

const run = (command, args, environment = env) => execFileSync(command, args, { cwd: root, env: environment, stdio: "inherit" });
// The Direct sidecars also ship as the standalone CLI, which supports macOS 13.
const sidecarEnv = platform === "macos" && !store ? { ...env, MACOSX_DEPLOYMENT_TARGET: "13.0" } : env;
run(process.execPath, ["scripts/bundle-sidecars.mjs"], sidecarEnv);
if (platform === "macos" && !trial) run(process.execPath, ["scripts/prepare-macos-icon.mjs"]);
const staging = path.join(root, "target/nsh", distribution);
await mkdir(staging, { recursive: true });
const scratch = await mkdtemp(path.join(staging, ".package-"));
try {
  const project = store ? await stageStoreProject(scratch, manifest)
    : trial ? await stageTrialProject(scratch, manifest, path.resolve(values.service)) : await stageProject(scratch, manifest);
  await useAuditedCrates(project, crates);
  run(env.NSH_BIN || "nsh", [
    "package", project, "--target", platform, "--out", scratch,
    "--id", identifier, "--app-version", version,
    "--icon", path.join(project, "src-tauri/icons/icon.png"),
    ...(target ? ["--arch", "arm64"] : []),
  ]);
  await checkAuditedCrates(project, crates);
  const mac = platform === "macos";
  // The name people see. Tauri names the installed app after `productName`.
  const { name } = manifest;
  const directory = mac ? path.join(scratch, `${name}.app/Contents`) : path.join(scratch, name);
  const resources = path.join(directory, mac ? "Resources/nsh" : "nsh");
  const info = JSON.parse(await readFile(path.join(resources, "app.json"), "utf8"));
  if (info.id !== identifier || info.version !== version || !(await stat(path.join(resources, "bundle.nshc"))).size) {
    throw new Error("Incomplete NSH package or mismatched release metadata");
  }
  // NSH 0.12 strips punctuation from Unix executable names and keeps spaces on Windows.
  const executable = name.replace(/[^a-zA-Z0-9]/g, "");
  const runnerName = platform === "windows" ? name + ".exe" : executable;
  const runner = path.join(directory, mac ? "MacOS" : "", runnerName);
  const binary = await stat(runner);
  if (!binary.isFile() || !binary.size) throw new Error("Missing Native Shell executable");
  // Releases have nothing of Chat, in the app or in the programs beside it, and the trial has it.
  run(process.execPath, ["scripts/check-features.mjs", "--packed", trial ? "desktop-trial" : "desktop", runner, path.join(resources, "bundle.nshc"), sidecars]);
  if (platform === "linux") {
    await packageLinux({
      directory, executable, identifier, version, env, trial: trial ? desktop : undefined, updater: release.plugins?.updater,
      sidecars, output: path.join(root, "release"),
    });
  } else {
    // Keep Cargo's own build products separate from the prebuilt NSH runner.
    const output = path.join(staging, target || "", "release");
    await mkdir(output, { recursive: true });
    await copyFile(runner, path.join(output, mac ? desktop : `${desktop}.exe`));
    const payload = path.join(output, "nsh");
    await rm(payload, { recursive: true, force: true });
    await cp(resources, payload, { recursive: true });
    const bundle = { ...release.bundle, resources: { [payload]: "nsh/" } };
    if (!mac) bundle.windows = { ...bundle.windows, webviewInstallMode: { type: "skip" } };
    const config = path.join(output, "nsh.bundle.json");
    await writeFile(config, JSON.stringify({ ...release, bundle }));
    const overlay = store ? "src-tauri/tauri.appstore.conf.json" : trial ? path.join(output, "trial.conf.json") : undefined;
    if (trial) await writeFile(overlay, JSON.stringify(await trialBundle({ version, output, sidecars })));
    run(process.execPath, [
      "node_modules/@tauri-apps/cli/tauri.js", "bundle", "--no-binary-patching", "--bundles", bundles,
      ...(overlay ? ["--config", overlay] : []), ...(store ? ["--no-sign"] : []),
      "--config", config, ...(target ? ["--target", target] : []),
    ], { ...env, CARGO_TARGET_DIR: staging });
    if (mac && release.plugins?.updater) {
      await packageRenamedApp({
        directory: path.join(output, "bundle/macos"), app: `${name}.app`, renamed: `${productName}.app`, version, env,
      });
    }
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
}
