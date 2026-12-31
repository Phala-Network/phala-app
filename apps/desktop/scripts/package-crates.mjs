import { copyFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";

const audited = path.resolve(import.meta.dirname, "../packaging/nsh/Cargo.lock");
const generated = (project) => path.join(project, ".nsh/rust-describe/Cargo.lock");

/** The crates from a registry or Git in a lock file, each with its version and checksum. */
const fetched = (lock) => lock.replaceAll("\r", "").split("[[package]]\n")
  .filter((entry) => entry.includes("\nsource = "))
  .map((entry) => entry.split("\ndependencies = ")[0].trim());

export function unauditedCrates(audited, built) {
  const known = new Set(fetched(audited));
  return fetched(built).filter((crate) => !known.has(crate));
}

/** NSH generates a Cargo workspace and leaves a lock file alone that is already there. */
export async function useAuditedCrates(project) {
  await mkdir(path.dirname(generated(project)), { recursive: true });
  await copyFile(audited, generated(project));
}

export async function checkAuditedCrates(project) {
  const other = unauditedCrates(await readFile(audited, "utf8"), await readFile(generated(project), "utf8"));
  if (other.length) throw new Error(`Built with crates that packaging/nsh/Cargo.lock does not have:\n${other.join("\n")}`);
}
