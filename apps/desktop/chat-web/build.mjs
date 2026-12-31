// Builds what the web app needs beside its own code, into src/nsh/chat/service/web:
// the ACI verifier with its sealed channel, and as WebAssembly the encryption of chats,
// the check of a machine's hardware proof and the colors of code. The last two run in workers.
//
// The verifier's `acceptedReleases` is not on npm yet, so it is built from a fixed
// commit with `verifier.patch`, which is proposed there. `verifier-transcript.patch`
// adds what was checked to a result and to a refusal, for the protection view.
// `verifier-padding.patch` hides how long a request is. `verifier-thread.patch` takes the
// check of a report from outside, as it runs in a worker: report.js, and verifier.js for the page.
// `verifier-collateral.patch` has the hardware proof checked as in the installed apps (hardware.ts), and tells a machine
// whose certificates could not be fetched, or do not hold now, from one that is not genuine.
// The TUF client that reads the signed list of releases comes from npm.
// Without a lockfile there, the date fixes what npm installs.
//
// --test-root <file>: trusts the stand-in hardware described there ({"root", "pccs"})
// in place of the vendor's. For tests only: it needs a `hardware-check` with the feature
// `test-root`, which nothing that ships has, and the output says so in its first line.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

const REPOSITORY = "https://github.com/Dstack-TEE/private-ai-gateway";
const COMMIT = "6a2e0fee6456c8134b7fb2bd7abe64722d97e4e7";
const PATCHES = ["verifier.patch", "verifier-transcript.patch", "verifier-padding.patch", "verifier-thread.patch", "verifier-collateral.patch"].map((name) => path.join(import.meta.dirname, name));
const TUF = "@freedomofpress/tuf-browser@0.3.0";
const INSTALLED_BEFORE = "2026-12-29";
/** The version whose rules, kinds of code and colors `chat-colors` and the app have. */
const COLORS_OF = "0.10.0";

const here = import.meta.dirname;
const root = path.resolve(here, "..");
const output = path.join(root, "src/nsh/chat/service/web");
const { values: { "test-root": testRoot } } = parseArgs({ options: { "test-root": { type: "string" } } });
const run = (cwd, command, ...args) => execFileSync(command, args, { cwd, stdio: "inherit" });

/** The verifier's source, patched and with its dependencies. Kept in .nsh between builds. */
async function source() {
  const patches = await Promise.all(PATCHES.map((patch) => readFile(patch, "utf8")));
  const kept = path.join(root, ".nsh/verifier");
  const mark = path.join(kept, "built-from");
  const from = `${COMMIT}\n${TUF}\n${INSTALLED_BEFORE}\n${patches.join("")}`;
  if (await readFile(mark, "utf8").catch(() => "") === from) return kept;
  const clone = await mkdtemp(path.join(tmpdir(), "verifier-"));
  try {
    run(clone, "git", "init", "--quiet");
    run(clone, "git", "fetch", "--quiet", "--depth", "1", REPOSITORY, COMMIT);
    run(clone, "git", "checkout", "--quiet", COMMIT);
    run(clone, "git", "apply", "--directory", "clients/verifier-ts", ...PATCHES);
    // Out of the repository, whose workspace would take the dependencies.
    await rm(kept, { recursive: true, force: true });
    await cp(path.join(clone, "clients/verifier-ts"), kept, { recursive: true });
    run(kept, "npm", "install", "--ignore-scripts", "--no-audit", "--no-fund", `--before=${INSTALLED_BEFORE}`, TUF);
    await writeFile(mark, from);
  } finally {
    await rm(clone, { recursive: true, force: true });
  }
  return kept;
}

const { build } = await import(path.join(await source(), "node_modules/esbuild/lib/main.js"));

const verifier = await source();
const OWN = ["verifier.ts", "report-thread.ts", "hardware.ts", "release-list.ts", "hash.ts"];
for (const file of OWN) await cp(path.join(here, file), path.join(verifier, file));
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
const hardware = testRoot && JSON.parse(await readFile(testRoot, "utf8"));

// The check of the hardware. hardware-check/web.sh made it.
const checking = path.join(root, hardware ? ".nsh/hardware-test" : ".nsh/hardware");
const program = await readFile(path.join(checking, "hardware_check_bg.wasm"));
// Which root certificate counts is no choice of the page, but in tests.
const choosable = WebAssembly.Module.exports(new WebAssembly.Module(program)).some(({ name }) => name === "verifyTo");
if (choosable !== Boolean(hardware)) {
  throw new Error(choosable ? "This hardware-check trusts what a test says: it must not be shipped." : "--test-root needs a hardware-check with the feature test-root.");
}
await writeFile(path.join(output, "hardware.wasm"), program);
await cp(path.join(root, "hardware-check/LICENSES.txt"), path.join(output, "hardware-licenses.txt"));

// What both are made of, so that neither takes a word from one of another build.
const made = createHash("sha256");
for (const file of ["built-from", ...OWN]) made.update(await readFile(path.join(verifier, file)));
made.update(program);
const BUILD = JSON.stringify(made.update(JSON.stringify(hardware) ?? "").digest("hex"));
await build({
  absWorkingDir: verifier, entryPoints: { verifier: "verifier.ts", report: "report-thread.ts" }, outdir: output, define: { BUILD, TEST_HARDWARE: JSON.stringify(hardware) ?? "undefined" },
  alias: { "hardware-check": path.join(checking, "hardware_check.js") },
  bundle: true, format: "esm", minify: true, platform: "browser", target: "es2022",
  ...(hardware && { banner: { js: "// FOR TESTS ONLY: trusts stand-in hardware." } }),
});

// `cargo build -p chat-records --lib --release --target wasm32-unknown-unknown` and
// `wasm-bindgen --target web` made these.
const records = path.join(root, ".nsh/records");
await cp(path.join(records, "chat_records.js"), path.join(output, "records.js"));
await cp(path.join(records, "chat_records_bg.wasm"), path.join(output, "records.wasm"));

// The colors of code: the same with `chat-colors`, made small with
// CARGO_PROFILE_RELEASE_OPT_LEVEL=z, into .nsh/colors.
const nsh = await realpath(execFileSync("sh", ["-c", "command -v nsh"], { encoding: "utf8" }).trim());
const version = execFileSync(nsh, ["--version"], { encoding: "utf8" }).split(" ")[1];
if (version !== COLORS_OF) {
  throw new Error(`The colors of code are made for NSH ${COLORS_OF}, and this is ${version}. Bring chat-colors (its syntect, kinds of code and LICENSES.txt), the colors in code-colors.ts and the names in code-language.ts to the new one.`);
}
const colors = path.join(root, ".nsh/colors");
await build({
  absWorkingDir: here, entryPoints: ["color-thread.ts"], outfile: path.join(output, "colors.js"),
  bundle: true, format: "esm", minify: true, platform: "browser", target: "es2022",
});
await cp(path.join(colors, "chat_colors_bg.wasm"), path.join(output, "colors.wasm"));
await cp(path.join(nsh, "../../runtime/web/nsh-syntaxes.bin"), path.join(output, "syntaxes.bin"));
await cp(path.join(root, "chat-colors/LICENSES.txt"), path.join(output, "colors-licenses.txt"));
console.log(output);
