// The native modules of a test app, the same for each, so that Rust builds them once.
import { readFile } from "node:fs/promises";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../../..");

/** The settings of the desktop app, with its modules as an app in the folder `app` finds them. Only there may they trust stand-in hardware. */
export async function manifestFor(app, testRoot) {
  const manifest = JSON.parse(await readFile(path.join(root, "nsh.json"), "utf8"));
  for (const module of Object.values(manifest.dependencies)) module.path = path.relative(app, path.join(root, module.path));
  manifest.dependencies["chat-host"].features.push("test-folder", ...(testRoot ? ["test-root"] : []));
  return manifest;
}
