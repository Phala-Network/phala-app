import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { packageRenamedApp } from "./macos-update.mjs";

test("the update for 0.17.0 holds the same app under its old folder name", { skip: process.platform === "win32" }, async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "pap-macos-update-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const key = path.join(directory, "key");
  execFileSync(process.execPath, ["node_modules/@tauri-apps/cli/tauri.js", "signer", "generate", "--ci", "--password", "test", "--write-keys", key]);
  const contents = path.join(directory, "Phala.app/Contents");
  await mkdir(path.join(contents, "MacOS"), { recursive: true });
  await writeFile(path.join(contents, "MacOS/app"), "program", { mode: 0o755 });
  await symlink("MacOS/app", path.join(contents, "link"));

  await packageRenamedApp({
    directory, app: "Phala.app", renamed: "Private AI Proxy.app", version: "1.2.3",
    env: { ...process.env, TAURI_SIGNING_PRIVATE_KEY: await readFile(key, "utf8"), TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "test" },
  });

  const archive = path.join(directory, "Private AI Proxy.app.tar.gz");
  const extracted = path.join(directory, "extracted");
  await mkdir(extracted);
  execFileSync("tar", ["-xzf", archive, "-C", extracted]);
  assert.deepEqual(await readdir(extracted), ["Private AI Proxy.app"]);
  const app = path.join(extracted, "Private AI Proxy.app/Contents");
  execFileSync("diff", ["-r", "--no-dereference", contents, app]);
  assert.equal((await stat(path.join(app, "MacOS/app"))).mode & 0o777, 0o755);
  // 0.17.0 refuses a package whose signature does not name its version.
  assert.match(Buffer.from(await readFile(`${archive}.sig`, "utf8"), "base64").toString(), /\tversion:1\.2\.3\n/);
  assert.deepEqual((await readdir(directory)).filter((name) => name.startsWith(".")), []);
});
