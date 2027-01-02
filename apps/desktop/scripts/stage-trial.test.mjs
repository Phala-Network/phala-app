import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { load } from "js-yaml";
import { DIRECT_DISTRIBUTION, sidecarDirectory, TRIAL_DISTRIBUTION } from "./distribution.mjs";
import { packageLinux } from "./nsh-linux.mjs";
import { releaseConfig } from "./release-config.mjs";
import { parseService, stageTrialProject, trialBundle, trialPrograms, trialVersion, variant } from "./stage-trial.mjs";

const root = path.resolve(import.meta.dirname, "..");
const readJson = async (file) => JSON.parse(await readFile(path.join(root, file), "utf8"));
const release = (schema) => ({ schema, app: { app_id: "0".repeat(40), compose_hash: "0".repeat(64) } });
const service = {
  addresses: ["https://chat.phala.internal"],
  releases: { service: [release("sealed-service-measurements/v1")], gateway: [release("gateway-measurements/v1"), release("gateway-measurements/v2")] },
};
const list = { url: "https://list.phala.internal/releases/", root: { signed: { _type: "root", keys: { one: {} } }, signatures: [{ sig: "00" }] } };
const available = (command) => !spawnSync(command, ["--version"]).error;

async function scratch(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "phala-trial-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("the staged app is the trial, and has Chat", async (t) => {
  const directory = await scratch(t);
  const settings = path.join(directory, "service.json");
  await writeFile(settings, JSON.stringify(service));
  const project = await stageTrialProject(directory, await readJson("nsh.json"), settings);
  const manifest = JSON.parse(await readFile(path.join(project, "nsh.json"), "utf8"));
  assert.deepEqual([manifest.name, manifest.window.title, manifest.id, manifest.schemes], [variant.name, variant.name, variant.identifier, [variant.identifier]]);
  assert.deepEqual(manifest.dependencies["pap-host"].features, ["trial"]);
  assert.ok(manifest.dependencies["chat-host"]);
  const entry = await readFile(path.join(project, manifest.entry), "utf8");
  assert.match(entry, /"https:\/\/chat\.phala\.internal"/);
  assert.match(entry, /"providers":\["redpill"\]/);
  const product = await readFile(path.join(project, "src/nsh/product.ts"), "utf8");
  assert.match(product, /"Phala Chat Trial"/);
  assert.ok(product.includes(`${variant.identifier}://oauth/return`));
  for (const [own, staged] of [["icons/icon.png", "src-tauri/icons/icon.png"], ["tray/protected.svg", "assets/tray/protected.svg"]]) {
    assert.deepEqual(await readFile(path.join(project, staged)), await readFile(path.join(root, "packaging/trial", own)));
    assert.notDeepEqual(await readFile(path.join(project, staged)), await readFile(path.join(root, staged)));
  }
});

test("the trial uses the signed release list for both endpoints and only offers RedPill", async () => {
  const file = await readJson("packaging/trial/service.json");
  const settings = parseService(JSON.stringify(file));
  assert.equal(settings.addresses.length, 2);
  assert.deepEqual(settings.providers, ["redpill"]);
  assert.ok(settings.releases.url && settings.releases.root.signed.roles.targets);
});

test("the installers get their names from variant.json", async (t) => {
  const output = await scratch(t);
  const bundle = await trialBundle({ version: "1.2.3-trial.4", output, sidecars: sidecarDirectory(TRIAL_DISTRIBUTION) });
  assert.deepEqual([bundle.productName, bundle.mainBinaryName, bundle.identifier], [variant.name, variant.slug, variant.identifier]);
  assert.deepEqual(bundle.plugins, { updater: null, "deep-link": { desktop: { schemes: [variant.identifier] } } });
  const hooks = await readFile(bundle.bundle.windows.nsis.installerHooks, "utf8");
  for (const value of [variant.name, variant.environment, variant.slug]) assert.match(hooks, new RegExp(`^!define \\w+ "${value}"\r$`, "m"));
});

test("two builds at once do not put their programs in one place", () => {
  assert.notEqual(sidecarDirectory(TRIAL_DISTRIBUTION), sidecarDirectory(DIRECT_DISTRIBUTION));
});

test("the trial cannot be built with an updater or a release channel", () => {
  assert.deepEqual(releaseConfig(TRIAL_DISTRIBUTION, {}), {});
  for (const env of [
    { RELEASE_CHANNEL: "beta" },
    { TAURI_UPDATER_PUBLIC_KEY: "key", TAURI_UPDATER_ENDPOINT: "https://pkg.test/desktop/stable/latest.json" },
  ]) assert.throws(() => releaseConfig(TRIAL_DISTRIBUTION, env), /no updater/);
  assert.equal(trialVersion("0.17.0", "3"), "0.17.0-trial.3");
  assert.throws(() => trialVersion("0.17.0", "3a"));
});

test("the settings of the service have one form", async () => {
  const parse = (settings) => parseService(JSON.stringify(settings));
  const redpillAlone = { ...service, providers: ["redpill"] };
  assert.deepEqual(parse(service), redpillAlone);
  assert.deepEqual(parse({ ...service, phalaSignIn: false }), redpillAlone);
  assert.deepEqual(parse({ ...service, phalaSignIn: true }), { ...service, providers: ["phala", "redpill"] });
  assert.deepEqual(parse({ ...service, addresses: ["https://CHAT.phala.internal./"] }), redpillAlone);
  assert.deepEqual(parse({ ...service, releases: list }).releases, list);
  const { service: own, gateway } = service.releases;
  const wrong = {
    "the example": await readJson("packaging/trial/service.example.json"),
    "a text": "https://chat.phala.internal",
    "no address": { ...service, addresses: [] },
    "one address as a text": { ...service, addresses: "https://chat.phala.internal" },
    "another name": { ...service, adresses: [] },
    "a text for the sign-in with Phala": { ...service, phalaSignIn: "no" },
    "releases and a list": { ...service, releases: { ...service.releases, ...list } },
    "only one kind": { ...service, releases: { service: own } },
    "missing app identity": { ...service, releases: { service: [{ ...own[0], app: { compose_hash: own[0].app.compose_hash } }], gateway } },
    "empty objects": { ...service, releases: { service: [{}], gateway: [{}] } },
    "texts": { ...service, releases: { service: "abc", gateway: "abc" } },
    "a mixed list": { ...service, releases: { service: [...own, "abc"], gateway } },
    "the other kind": { ...service, releases: { service: gateway, gateway: own } },
    "an empty root": { ...service, releases: { ...list, root: {} } },
    "a root without signatures": { ...service, releases: { ...list, root: { ...list.root, signatures: [] } } },
  };
  for (const address of ["http://chat.phala.internal", "https://chat.example.com.", "https://EXAMPLE.org", "https://a.invalid", "https://user@chat.phala.internal", "https://chat.phala.internal/path", "chat.phala.internal", 1, {}]) {
    wrong[`the address ${JSON.stringify(address)}`] = { ...service, addresses: [...service.addresses, address] };
  }
  for (const [what, settings] of Object.entries(wrong)) assert.throws(() => parse(settings), undefined, what);
});

test("the Linux packages of the trial share no file with the released one and add no repository", { skip: !available("nfpm") || !available("rpm") || !available("dpkg-deb") }, async (t) => {
  const directory = await scratch(t);
  const sidecars = path.join(directory, "sidecars");
  await mkdir(sidecars);
  await mkdir(path.join(directory, "nsh"));
  await writeFile(path.join(directory, "nsh/bundle.nshc"), "bytecode");
  const triple = `${process.arch === "arm64" ? "aarch64" : "x86_64"}-unknown-linux-gnu`;
  for (const name of trialPrograms) await writeFile(path.join(sidecars, `${name}-${triple}`), "binary");
  const listed = {};
  for (const [name, identifier] of [["trial", variant.identifier], ["released", "org.dstack.private-ai-proxy"]]) {
    await writeFile(path.join(directory, "Runner"), "runner");
    await writeFile(path.join(directory, `${identifier}.desktop`), "[Desktop Entry]\nExec=Runner %u\n");
    await writeFile(path.join(directory, `${identifier}.png`), "icon");
    const packages = await packageLinux({
      directory, executable: "Runner", identifier, sidecars, version: "1.2.3", env: process.env,
      output: path.join(directory, name), trial: name === "trial" ? variant.slug : undefined,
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
  assert.equal(run("dpkg-deb", "-f", deb, "Package"), variant.slug);
  const control = run("sh", "-c", 'dpkg-deb --ctrl-tarfile "$1" | tar t', "sh", deb).split("\n").map((name) => path.basename(name));
  assert.deepEqual(control.sort(), ["control", "md5sums", "prerm"]);
  assert.match(run("rpm", "-qp", "--scripts", rpm), /^preuninstall scriptlet[^]*phala-chat-trial/);
  assert.doesNotMatch(run("rpm", "-qp", "--scripts", rpm), /post(in|un|trans)|yum\.repos\.d/);
});

test("only a push to one branch builds the trial, and the job with the keys runs nothing of this repository", async () => {
  const text = await readFile(path.join(root, "../../.github/workflows/desktop-trial.yml"), "utf8");
  const { on, permissions, jobs } = load(text);
  assert.deepEqual(on, { push: { branches: ["trial/desktop-2"] } });
  assert.deepEqual(permissions, { contents: "read" });
  assert.deepEqual(Object.keys(jobs), ["build", "sign"]);
  for (const job of Object.values(jobs)) assert.equal(job.permissions, undefined);
  assert.doesNotMatch(JSON.stringify(jobs.build), /secrets|github\.token/);
  assert.deepEqual(jobs.sign.steps.flatMap(({ uses }) => uses ? [uses.split("@")[0]] : []), ["actions/download-artifact", "actions/upload-artifact"]);
  assert.doesNotMatch(JSON.stringify(jobs.sign), /\b(npm|node|nsh|cargo)\b|scripts\//);
  // The job that signs has only the app, so what it gives the app is written in it.
  const grants = (plist) => plist.replace(/<!--[^]*?-->/g, "").match(/<dict>[^]*<\/dict>/)[0].replace(/\s/g, "");
  const signing = jobs.sign.steps.map(({ run = "" }) => run).join("\n");
  assert.equal(grants(signing), grants(await readFile(path.join(root, "packaging/trial/app.entitlements"), "utf8")));
});
