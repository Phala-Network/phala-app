import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { appVersion } from "./release-channel.mjs";

const manifest = JSON.parse(readFileSync(new URL("../packaging/distribution.json", import.meta.url), "utf8"));
export const binaryPackages = manifest.binaries;
export const binaries = Object.keys(binaryPackages);
export const aliases = manifest.aliases;
export const cliTargets = manifest.targets;

export const DIRECT_DISTRIBUTION = "direct";
export const MAC_APP_STORE_DISTRIBUTION = "mac-app-store";
// The internal trial of Chat, an app of its own: "Chat trial" in docs/distribution.md.
export const TRIAL_DISTRIBUTION = "trial";
export const MAC_APP_STORE_SIDECARS = Object.freeze([
  "private-ai-proxy-service",
]);
export const MACOS_TARGET = cliTargets.find(({ platform }) => platform === "macos").rustTarget;

export function distribution(value = process.env.PAP_DISTRIBUTION) {
  const channel = value?.trim() || DIRECT_DISTRIBUTION;
  if (![DIRECT_DISTRIBUTION, MAC_APP_STORE_DISTRIBUTION, TRIAL_DISTRIBUTION].includes(channel)) {
    throw new Error(`Unsupported desktop distribution: ${JSON.stringify(channel)}`);
  }
  return channel;
}

/** Where the programs beside the app are put for a package. The trial has a place of its own, as both may be built at once. */
export const sidecarDirectory = (channel) => fileURLToPath(new URL(channel === TRIAL_DISTRIBUTION ? "../target/nsh/trial/binaries" : "../src-tauri/binaries", import.meta.url));

export function takeDistributionArgument(args) {
  let selected;
  const remaining = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--distribution") {
      selected = args[index + 1];
      if (!selected) throw new Error("--distribution requires a value");
      index += 1;
    } else if (argument.startsWith("--distribution=")) {
      selected = argument.slice("--distribution=".length);
    } else {
      remaining.push(argument);
    }
  }
  return { distribution: distribution(selected), args: remaining };
}

// CFBundleVersion: up to three period-separated integers, at most 18
// characters (Apple TN2420, "Numbering Conventions").
export function validateAppStoreBuildNumber(value) {
  if (typeof value !== "string" || value.length > 18 || !/^\d+(?:\.\d+){0,2}$/.test(value)) {
    throw new Error("App Store build number must be one to three period-separated integers of at most 18 characters");
  }
  return value;
}

// App Store builds of one marketing version differ only in CFBundleVersion.
// The backend handshake compares build versions, so it carries that number.
export function runtimeBuildVersion(env = process.env) {
  const build = env.APPLE_APP_STORE_BUILD_NUMBER?.trim();
  return build ? `${appVersion()}+${build}` : undefined;
}
