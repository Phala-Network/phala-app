// Upgrades a real 0.17.0 macOS app to this build and back on a disposable runner:
// twice through its own updater, then as a disk image install beside it. Both
// builds trust the test feed and key that desktop-macos-upgrade.yml creates.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import os from "node:os";
import path from "node:path";

import { launchdJob, launchdLabel, processExists, waitFor } from "./install-lifecycle.mjs";

const { UPGRADE_OLD: oldBundles, UPGRADE_NEW: newBundles, UPGRADE_TLS: tls, UPGRADE_SCREENSHOTS: screenshots } = process.env;
assert.equal(process.env.GITHUB_ACTIONS, "true", "The upgrade test requires a disposable GitHub Actions runner");
assert.equal(process.platform, "darwin");

const OLD = "/Applications/Private AI Proxy.app";
const NEW = "/Applications/Phala.app";
const PREVIOUS_ID = "org.dstack.private-ai-proxy";
const CURRENT_ID = "com.phala.app";
const home = os.homedir();
const links = path.join(home, ".local/bin");
const executable = (bundle, name) => path.join(bundle, "Contents/MacOS", name);
const run = (file, ...args) => execFileSync(file, args, { encoding: "utf8", timeout: 60_000 }).trim();
const info = (bundle, key) => run("/usr/libexec/PlistBuddy", "-c", `Print :${key}`, path.join(bundle, "Contents/Info.plist"));
const cli = (bundle, ...args) => run(executable(bundle, "private-ai-proxy"), ...args);
const backend = (bundle) => JSON.parse(cli(bundle, "--json", "status")).backend;
const newVersion = info(path.join(newBundles, "macos/Phala.app"), "CFBundleShortVersionString");

/** The app processes that run now, by their executable. */
function apps() {
  return run("ps", "-axo", "pid=,comm=").split("\n").flatMap((line) => {
    const [, pid, command] = line.match(/^\s*(\d+) (.*)$/) ?? [];
    return command?.endsWith("/Contents/MacOS/private-ai-proxy-desktop") ? [{ pid: Number(pid), command }] : [];
  });
}
const appOf = (bundle) => apps().find(({ command }) => command === executable(bundle, "private-ai-proxy-desktop"));

function script(pid, body) {
  const result = spawnSync("osascript", ["-e", [
    'tell application "System Events"', `tell (first process whose unix id is ${pid})`, body, "end tell", "end tell",
  ].join("\n")], { encoding: "utf8", timeout: 30_000 });
  return result.status === 0 ? { output: result.stdout.trim() } : { error: result.stderr.trim() };
}

function screenshot(name) {
  mkdirSync(screenshots, { recursive: true });
  run("screencapture", "-x", path.join(screenshots, `${name}.png`));
}

async function open(bundle) {
  run("open", bundle);
  return (await waitFor(`${bundle} to open`, () => appOf(bundle))).pid;
}

async function quit(pid) {
  process.kill(pid, "SIGTERM");
  await waitFor("the app to quit", () => !processExists(pid));
}

/** One app, one login service that runs its backend, one set of command links. */
async function assertInstalled(bundle, { version, id }) {
  const running = await waitFor(`the ${version} service of ${bundle}`, () => {
    const current = backend(bundle);
    return current?.version === version && current.executable === executable(bundle, "private-ai-proxy-service") && current;
  }, 120_000);
  await waitFor("launchd to run that service", () => launchdJob()?.includes(`pid = ${running.processId}\n`));
  assert.equal(info(bundle, "CFBundleIdentifier"), id);
  assert.deepEqual(apps().map(({ command }) => command), [executable(bundle, "private-ai-proxy-desktop")], "Expected one running app");
  await waitFor("the command links", () => {
    try {
      return realpathSync(readlinkSync(path.join(links, "pap"))) === executable(bundle, "private-ai-proxy");
    } catch {
      return false;
    }
  });
  const settings = JSON.parse(cli(bundle, "--json", "settings", "show")).settings;
  assert.equal(settings.notifications.enabled, false, "The upgrade lost a setting");
  return running;
}

let feed;
const server = createServer({ key: readFileSync(path.join(tls, "key.pem")), cert: readFileSync(path.join(tls, "cert.pem")) }, (request, response) => {
  if (request.url === "/desktop/stable/latest.json" && feed) {
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify(feed));
  } else if (feed?.files[request.url]) {
    createReadStream(feed.files[request.url]).pipe(response);
  } else {
    response.statusCode = 404;
    response.end();
  }
});

/** Offers `archives` as `version`, signed for it, under their feed targets. */
function publish(version, archives) {
  const files = {};
  const platforms = {};
  for (const [target, archive] of Object.entries(archives)) {
    run(process.execPath, "../node_modules/@tauri-apps/cli/tauri.js", "signer", "sign", "--app-version", version, archive);
    const url = `/${version}/${encodeURIComponent(path.basename(archive))}`;
    files[url] = archive;
    platforms[target] = { url: `https://localhost:8443${url}`, signature: readFileSync(`${archive}.sig`, "utf8") };
  }
  feed = { version, platforms, files };
}

/** Installs the offered update as a person does, from the menu bar. */
async function restartToUpdate(pid) {
  const icon = "menu bar item 1 of menu bar 2";
  await waitFor("Restart to Update in the menu bar menu", () => {
    const { output, error } = script(pid, `click ${icon}\ndelay 1\nset found to exists menu item "Restart to Update" of menu 1 of ${icon}\nif found then click menu item "Restart to Update" of menu 1 of ${icon}\nif not found then key code 53\nreturn found`);
    if (error) console.log(error);
    return output === "true";
  }, 180_000);
  await waitFor("the app to quit for the update", () => !processExists(pid), 120_000);
}

const archive = (name) => path.join(newBundles, "macos", name);
await new Promise((resolve) => server.listen(8443, "localhost", resolve));
try {
  assert.ok(!existsSync(OLD) && !existsSync(NEW), "The app is already installed");
  console.log("Install 0.17.0");
  run("ditto", path.join(oldBundles, "macos/Private AI Proxy.app"), OLD);
  publish(newVersion, { "darwin-aarch64": archive("Private AI Proxy.app.tar.gz"), "darwin-aarch64-phala": archive("Phala.app.tar.gz") });
  let pid = await open(OLD);
  await waitFor("the 0.17.0 service", () => backend(OLD), 120_000);
  cli(OLD, "--yes", "settings", "set", "notifications.enabled", "false");
  await assertInstalled(OLD, { version: "0.17.0", id: PREVIOUS_ID });

  console.log(`0.17.0 updates itself to ${newVersion}, keeps its folder and reopens`);
  await restartToUpdate(pid);
  pid = (await waitFor("the updated app to reopen", () => appOf(OLD), 120_000)).pid;
  assert.equal(info(OLD, "CFBundleShortVersionString"), newVersion);
  assert.ok(!existsSync(NEW), "The update installed a second app");
  await assertInstalled(OLD, { version: newVersion, id: CURRENT_ID });
  await waitFor("the Open at Login question", () => script(pid, 'return exists button "Open at Login" of sheet 1 of window 1').output === "true");
  screenshot("open-at-login-question");
  assert.ifError(script(pid, 'click button "Not Now" of sheet 1 of window 1').error);

  console.log(`${newVersion} updates itself, takes the new folder name and reopens`);
  await quit(pid);
  publish("0.99.0", { "darwin-aarch64-phala": archive("Phala.app.tar.gz") });
  await restartToUpdate(await open(OLD));
  pid = (await waitFor("the renamed app to reopen", () => appOf(NEW), 120_000)).pid;
  assert.ok(!existsSync(OLD), "The update left the previous folder");
  await assertInstalled(NEW, { version: newVersion, id: CURRENT_ID });
  assert.notEqual(script(pid, 'return exists button "Open at Login" of sheet 1 of window 1').output, "true", "The question was asked twice");

  console.log("Go back to 0.17.0");
  feed = undefined;
  await quit(pid);
  cli(NEW, "--yes", "service", "disable");
  cli(NEW, "--yes", "service", "stop");
  cli(NEW, "--yes", "cli", "uninstall");
  rmSync(NEW, { recursive: true });
  run("ditto", path.join(oldBundles, "macos/Private AI Proxy.app"), OLD);
  cli(OLD, "service", "enable");
  pid = await open(OLD);
  const kept = await assertInstalled(OLD, { version: "0.17.0", id: PREVIOUS_ID });

  console.log("Install the new disk image beside 0.17.0");
  const mount = path.join(process.env.RUNNER_TEMP, "upgrade-dmg");
  run("hdiutil", "attach", process.env.UPGRADE_DMG, "-readonly", "-nobrowse", "-mountpoint", mount);
  try {
    run("ditto", path.join(mount, "Phala.app"), NEW);
  } finally {
    run("hdiutil", "detach", mount);
  }
  const beside = await open(NEW);
  // These builds have no signing team, so nothing proves that the other copy is
  // ours: the app must neither offer to remove it nor take over its service.
  await new Promise((resolve) => setTimeout(resolve, 15_000));
  assert.ok(existsSync(OLD) && processExists(pid) && processExists(beside));
  assert.equal(backend(OLD)?.instanceId, kept.instanceId, "The new app stopped the other copy's service");
  assert.notEqual(script(beside, 'return exists button "Move to Trash" of sheet 1 of window 1').output, "true");
  screenshot("beside-an-unverified-copy");

  console.log("Remove 0.17.0 as the prompt does, and reopen");
  await quit(pid);
  await quit(beside);
  rmSync(OLD, { recursive: true });
  process.kill(kept.processId, "SIGTERM");
  await waitFor("the previous service to stop", () => !processExists(kept.processId));
  pid = await open(NEW);
  await assertInstalled(NEW, { version: newVersion, id: CURRENT_ID });

  await quit(pid);
  cli(NEW, "--yes", "service", "disable", "--for-uninstall");
  cli(NEW, "--yes", "service", "stop");
  assert.equal(launchdJob(), null, `Uninstall left ${launchdLabel} loaded`);
  console.log("PASS macOS upgrade");
} catch (error) {
  screenshot("failure");
  console.error("Running apps:", apps());
  throw error;
} finally {
  server.close();
  server.closeAllConnections();
}
