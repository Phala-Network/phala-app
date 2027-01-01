import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { binaries, TRIAL_DISTRIBUTION } from "./distribution.mjs";
import { packageLinux } from "./nsh-linux.mjs";
import { releaseConfig } from "./release-config.mjs";
import { checkService, stageTrialProject, trialVersion } from "./stage-trial.mjs";

const root = path.resolve(import.meta.dirname, "..");
const readJson = async (file) => JSON.parse(await readFile(path.join(root, file), "utf8"));
const trial = await readJson("src-tauri/tauri.trial.conf.json");
const service = { addresses: ["https://chat.test"], releases: { service: [{}], gateway: [{}] } };
const available = (command) => !spawnSync(command, ["--version"]).error;

async function scratch(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "phala-trial-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("the staged app is the trial, and the released manifest stays as it is", async (t) => {
  const directory = await scratch(t);
  const settings = path.join(directory, "service.json");
  await writeFile(settings, JSON.stringify(service));
  const project = await stageTrialProject(directory, await readJson("nsh.json"), trial, settings);
  const manifest = JSON.parse(await readFile(path.join(project, "nsh.json"), "utf8"));
  assert.equal(manifest.name, trial.productName);
  assert.equal(manifest.window.title, trial.productName);
  assert.equal(manifest.id, trial.identifier);
  assert.deepEqual(manifest.schemes, trial.plugins["deep-link"].desktop.schemes);
  assert.deepEqual(manifest.dependencies["pap-host"].features, ["trial"]);
  assert.match(await readFile(path.join(project, manifest.entry), "utf8"), /https:\/\/chat\.test/);
  assert.match(await readFile(path.join(project, "src/nsh/product.ts"), "utf8"), /"Phala Chat Trial"/);
  for (const [own, staged] of [["icons/icon.png", "src-tauri/icons/icon.png"], ["tray/protected.svg", "assets/tray/protected.svg"]]) {
    assert.deepEqual(await readFile(path.join(project, staged)), await readFile(path.join(root, "packaging/trial", own)));
    assert.notDeepEqual(await readFile(path.join(project, staged)), await readFile(path.join(root, staged)));
  }
  const released = await readJson("nsh.json");
  assert.equal(released.dependencies["pap-host"].features, undefined);
  assert.equal(released.entry, "src/nsh/App.tsx");
});

test("the trial cannot be built with an updater, a release channel or an unfinished service", async () => {
  assert.deepEqual(releaseConfig(TRIAL_DISTRIBUTION, {}), {});
  for (const env of [
    { RELEASE_CHANNEL: "beta" },
    { TAURI_UPDATER_PUBLIC_KEY: "key", TAURI_UPDATER_ENDPOINT: "https://pkg.test/desktop/stable/latest.json" },
  ]) assert.throws(() => releaseConfig(TRIAL_DISTRIBUTION, env), /no updater/);
  checkService(service);
  checkService({ ...service, releases: { url: "https://list.test/", root: { signed: {} } } });
  const example = await readJson("packaging/trial/service.example.json");
  for (const wrong of [example, { ...service, addresses: ["http://chat.test"] }, { ...service, releases: { service: [], gateway: [] } }, { ...service, releases: undefined }]) {
    assert.throws(() => checkService(wrong));
  }
  assert.equal(trialVersion("0.17.0", "3"), "0.17.0-trial.3");
  assert.throws(() => trialVersion("0.17.0", "3a"));
});

test("the Linux packages of the trial share no file with the released one and add no repository", { skip: !available("nfpm") || !available("rpm") || !available("dpkg-deb") }, async (t) => {
  const directory = await scratch(t);
  const sidecars = path.join(directory, "sidecars");
  await mkdir(sidecars);
  await mkdir(path.join(directory, "nsh"));
  await writeFile(path.join(directory, "nsh/bundle.nshc"), "bytecode");
  const triple = `${process.arch === "arm64" ? "aarch64" : "x86_64"}-unknown-linux-gnu`;
  for (const name of [...binaries, "phala-pdf-reader"]) await writeFile(path.join(sidecars, `${name}-${triple}`), "binary");
  const listed = {};
  for (const [name, identifier] of [["trial", trial.identifier], ["released", "com.phala.app"]]) {
    await writeFile(path.join(directory, "Runner"), "runner");
    await writeFile(path.join(directory, `${identifier}.desktop`), "[Desktop Entry]\nExec=Runner %u\n");
    await writeFile(path.join(directory, `${identifier}.png`), "icon");
    const packages = await packageLinux({
      directory, executable: "Runner", identifier, sidecars, version: "1.2.3", env: process.env,
      output: path.join(directory, name), trial: name === "trial" ? trial.mainBinaryName : undefined,
    });
    listed[name] = packages;
  }
  const [deb, rpm, ...others] = listed.trial;
  assert.deepEqual(others, []);
  const run = (command, ...args) => execFileSync(command, args, { encoding: "utf8" }).trim();
  const files = (file) => run("rpm", "-qpl", file).split("\n");
  const released = new Set(files(listed.released[1]));
  assert.deepEqual(files(rpm).filter((file) => released.has(file)), []);
  for (const field of ["Conflicts", "Replaces", "Provides"]) assert.equal(run("dpkg-deb", "-f", deb, field), "");
  assert.equal(run("dpkg-deb", "-f", deb, "Package"), trial.mainBinaryName);
  const control = run("sh", "-c", 'dpkg-deb --ctrl-tarfile "$1" | tar t', "sh", deb).split("\n").map((name) => path.basename(name));
  assert.deepEqual(control.sort(), ["control", "md5sums", "prerm"]);
  assert.match(run("rpm", "-qp", "--scripts", rpm), /^preuninstall scriptlet[^]*phala-chat-trial/);
  assert.doesNotMatch(run("rpm", "-qp", "--scripts", rpm), /post(in|un|trans)|yum\.repos\.d/);
});
