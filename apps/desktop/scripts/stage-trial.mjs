// The Chat trial as an app of its own: what `nsh package` and the installers get in place of
// the released app's. Its names are in packaging/trial/variant.json alone, which
// core/build.rs reads too.
import { readFileSync } from "node:fs";
import { cp, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { entryFor } from "./chat-entry.mjs";
import { stageProject } from "./package-app-store.mjs";

const root = path.resolve(import.meta.dirname, "..");
const own = (file) => path.join(root, "packaging/trial", file);

export const variant = Object.freeze(JSON.parse(readFileSync(own("variant.json"), "utf8")));

/** The trial of this build. Its packages sort before the release that it is made from. */
export function trialVersion(version, build = process.env.PAP_TRIAL_BUILD?.trim() || "0") {
  if (!/^(0|[1-9]\d{0,8})$/.test(build)) throw new Error("PAP_TRIAL_BUILD must be a number");
  return `${version.split("-")[0]}-trial.${build}`;
}

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const hasOnly = (value, keys) => isObject(value) && Object.keys(value).sort().join() === [...keys].sort().join();
/** Names that no service has: RFC 2606 and 6761. */
const RESERVED = /(^|\.)(example(\.(com|net|org))?|invalid|test|localhost)$/;

function httpsAddress(value, what, { path: withPath }) {
  const url = typeof value === "string" ? URL.parse(value) : null;
  const host = url?.hostname.replace(/\.+$/, "");
  if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash || !host || RESERVED.test(host) || (!withPath && url.pathname !== "/")) {
    throw new Error(`${what} must be the https address of the real service`);
  }
  url.hostname = host;
  return withPath ? url.href : url.origin;
}

function acceptedReleases(value, schemas, what) {
  const accepted = Array.isArray(value) && value.length > 0
    && value.every((release) => isObject(release) && schemas.includes(release.schema) && /^[0-9a-f]{40}$/.test(release.app?.app_id) && /^[0-9a-f]{64}$/.test(release.app?.compose_hash));
  if (!accepted) throw new Error(`${what} must list releases of ${schemas.join(" or ")}`);
  return value;
}

/**
 * The settings of the chat service, in the one form that a build takes. `releases` is either
 * where the signed list is and the root metadata that makes it believable, or the releases
 * themselves. Only with `phalaSignIn` can new users sign in with Phala Cloud too, and not with
 * RedPill alone. Nothing else may be in it, so a mistyped name does not pass.
 */
export function parseService(text) {
  const { phalaSignIn = false, ...settings } = JSON.parse(text);
  if (!hasOnly(settings, ["addresses", "releases"])) throw new Error("The settings have `addresses`, `releases` and perhaps `phalaSignIn`, and nothing else");
  if (typeof phalaSignIn !== "boolean") throw new Error("`phalaSignIn` is true or false");
  const providers = phalaSignIn ? ["phala", "redpill"] : ["redpill"];
  const { addresses, releases } = settings;
  if (!Array.isArray(addresses) || !addresses.length) throw new Error("`addresses` names at least one instance of the service");
  const checked = addresses.map((address) => httpsAddress(address, "Each of `addresses`", { path: false }));
  if (hasOnly(releases, ["url", "root"])) {
    const { root: metadata } = releases;
    if (metadata?.signed?._type !== "root" || !isObject(metadata.signed.keys) || !Object.keys(metadata.signed.keys).length || !Array.isArray(metadata.signatures) || !metadata.signatures.length) {
      throw new Error("`releases.root` must be the signed root metadata of the list");
    }
    return { addresses: checked, providers, releases: { url: httpsAddress(releases.url, "`releases.url`", { path: true }), root: metadata } };
  }
  if (!hasOnly(releases, ["service", "gateway"])) throw new Error("`releases` has `url` and `root`, or `service` and `gateway`");
  return {
    addresses: checked,
    providers,
    releases: {
      service: acceptedReleases(releases.service, ["sealed-service-measurements/v1"], "`releases.service`"),
      gateway: acceptedReleases(releases.gateway, ["gateway-measurements/v1", "gateway-measurements/v2"], "`releases.gateway`"),
    },
  };
}

/** The app itself, for `nsh package`. */
export async function stageTrialProject(scratch, manifest, serviceFile) {
  const service = parseService(await readFile(serviceFile, "utf8"));
  Object.assign(manifest, { name: variant.name, id: variant.identifier, entry: "App.tsx", schemes: [variant.identifier] });
  manifest.window.title = variant.name;
  const project = await stageProject(scratch, manifest, ["trial"]);
  await writeFile(path.join(project, "App.tsx"), entryFor(service, "./src/nsh/AppWithService"));
  await writeFile(path.join(project, "src/nsh/product.ts"), `import mark from "./assets/app-icon-light.png";\nexport const PRODUCT = ${JSON.stringify(variant.name)};\nexport const MARK = mark;\nexport const ACCOUNT_RETURN_URL = "${variant.identifier}://oauth/return";\n`);
  await cp(own("icons/icon.png"), path.join(project, "src-tauri/icons/icon.png"));
  await cp(own("tray"), path.join(project, "assets/tray"), { recursive: true });
  for (const look of ["light", "dark"]) await cp(own(`app-icon-${look}.png`), path.join(project, `src/nsh/assets/app-icon-${look}.png`));
  return project;
}

/**
 * What `tauri bundle` gets on top of src-tauri/tauri.conf.json. Writes the installer's hooks to
 * the folder `output`, and takes the other programs from `sidecars`.
 */
export async function trialBundle({ version, output, sidecars }) {
  const hooks = path.join(output, "windows-trial.nsh");
  const define = (name, value) => `!define ${name} "${value}"`;
  await writeFile(hooks, [
    "!define PAP_TRIAL",
    define("PAP_DISPLAY_NAME", variant.name),
    define("PAP_ENVIRONMENT", variant.environment),
    define("PAP_SETTINGS_NAME", variant.slug),
    `!include "${path.join(root, "src-tauri/installer/windows.nsh")}"`,
  ].join("\r\n") + "\r\n");
  const icon = (name) => own(`icons/${name}`);
  return {
    productName: variant.name, mainBinaryName: variant.slug, identifier: variant.identifier, version,
    plugins: { updater: null, "deep-link": { desktop: { schemes: [variant.identifier] } } },
    bundle: {
      createUpdaterArtifacts: false, category: "Productivity", ...trialDescription,
      externalBin: trialPrograms.map((name) => path.join(sidecars, name)),
      icon: ["32x32.png", "128x128.png", "128x128@2x.png", "icon.icns", "icon.ico"].map(icon),
      macOS: { entitlements: own("app.entitlements"), infoPlist: own("Info.plist") },
      windows: { nsis: { installerIcon: icon("icon.ico"), uninstallerIcon: icon("icon.ico"), installerHooks: hooks } },
    },
  };
}

export const trialDescription = Object.freeze({
  shortDescription: "Internal trial of Phala Chat",
  longDescription: "End-to-end encrypted chats. Runs beside the released Phala app and shares nothing with it.",
});

/** The programs beside the app. */
export const trialPrograms = Object.freeze(["private-ai-proxy", "private-ai-proxy-service", "private-ai-proxy-helper", "phala-pdf-reader"]);
