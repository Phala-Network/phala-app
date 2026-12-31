// Packages are built from the crates of a lock file in the repository, which RustSec audits.
//   node scripts/package-crates.mjs <app> <lock file>   checks an app after `nsh package`
import { copyFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";

const generated = (app) => path.join(app, ".nsh/rust-describe/Cargo.lock");

/** The crates from a registry or Git in a lock file, each with its version and checksum. */
const fetched = (lock) => lock.replaceAll("\r", "").split("[[package]]\n")
  .filter((entry) => entry.includes("\nsource = "))
  .map((entry) => entry.split("\ndependencies = ")[0].trim());

export function unauditedCrates(audited, built) {
  const known = new Set(fetched(audited));
  return fetched(built).filter((crate) => !known.has(crate));
}

/** NSH generates a Cargo workspace and leaves a lock file alone that is already there. */
export async function useAuditedCrates(app, lock) {
  await mkdir(path.dirname(generated(app)), { recursive: true });
  await copyFile(lock, generated(app));
}

export async function checkAuditedCrates(app, lock) {
  const other = unauditedCrates(await readFile(lock, "utf8"), await readFile(generated(app), "utf8"));
  if (other.length) throw new Error(`Built with crates that ${lock} does not have:\n${other.join("\n")}`);
}

if (import.meta.main) await checkAuditedCrates(process.argv[2], process.argv[3]);
