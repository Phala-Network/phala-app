// The signed list of releases, for the web app. It gives a list only if enough
// holders signed it, all its parts belong together and are in date, and it is not
// older than the last one accepted here. services/chat/SPEC.md §6.
import { type FileBackend, TUFClient } from "@freedomofpress/tuf-browser";
import { hashOf } from "./hash.js";
import { validateAcceptedReleases } from "./src/release.js";

interface Values {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

export interface ReleaseList {
  /** Holds `metadata/` and `targets/`. It need not be trusted. */
  url: string;
  /** The root metadata that the app is shipped with. */
  root: object;
}

const TIME_LIMIT = 60_000;
/** An entry is about 2 KiB. */
const ENTRY_LIMIT = 64 * 1024;
const LIST = "list";
const ACCEPTED = "accepted version";
/** The library's words for an answer other than 2xx. 404 and 403 say that there is no list, any other that the host is out of order. */
const OUT_OF_ORDER = /^Failed to fetch\b.*: (?!40[34]\b)\d{3}\b/;
const entryAt = (hash: string) => `entry/${hash}`;

/** `values` are kept for the list alone. Throws when there is none that holds: a `TypeError`, as `fetch` does, or a `TimeoutError` when it could not be reached. */
export function readReleaseList(list: ReleaseList, values: Values) {
  // Tabs share the values, and two at once could lower the accepted version.
  return navigator.locks.request("release list", () => {
    let limit: ReturnType<typeof setTimeout>;
    const late = new Promise<never>((_, reject) => { limit = setTimeout(() => reject(new DOMException("it did not arrive in time", "TimeoutError")), TIME_LIMIT); });
    return Promise.race([read(list, values), late])
      .catch((error) => { throw error instanceof Error && OUT_OF_ORDER.test(error.message) ? new TypeError(error.message) : error; })
      .finally(() => clearTimeout(limit));
  });
}

async function read({ url, root }: ReleaseList, values: Values, again = false) {
  const base = url.replace(/\/*$/, "/");
  const backend: FileBackend = {
    // What is damaged here counts as missing, and is asked for again.
    read: async (key) => {
      try {
        return JSON.parse(await values.getItem(key) ?? "null") ?? undefined;
      } catch {
        return undefined;
      }
    },
    write: (key, value) => values.setItem(key, JSON.stringify(value)),
    writeRaw: (key, value) => values.setItem(key, new TextDecoder().decode(value)),
    delete: (key) => values.removeItem(key),
  };
  const client = new TUFClient(`${base}metadata/`, JSON.stringify(root), LIST, `${base}targets/`, { backend });
  // What is kept may still hold when there is nothing newer to get.
  let missed: unknown;
  await client.updateTUF().catch((error) => { missed = error; });
  const kept = (role: string) => backend.read(`${LIST}/${role}.json`);
  const [timestamp, snapshot, targets] = await Promise.all(["timestamp", "snapshot", "targets"].map(kept));
  const fits = timestamp && snapshot && targets
    && timestamp.signed.meta["snapshot.json"]?.version === snapshot.signed.version
    && snapshot.signed.meta["targets.json"]?.version === targets.signed.version;
  if (!fits) {
    // So that the next try gets all of it.
    await backend.delete(`${LIST}/timestamp.json`);
    // The page before may have gone in the middle of its reading, as when it leads to the sign-in. That is no fault.
    if (!missed && !again) return read({ url, root }, values, true);
    throw missed ?? new Error("it is not complete");
  }
  const signers = await kept("root") ?? root as typeof timestamp;
  const expires = Math.min(...[signers, timestamp, snapshot, targets].map(({ signed }) => Date.parse(signed.expires)));
  if (!(Date.now() < expires)) throw missed ?? new Error("it has expired");
  const { version } = targets.signed;
  if (!(version >= (Number(await values.getItem(ACCEPTED)) || 0))) throw new Error("it is older than the last one");

  const entry = async (name: string) => {
    const { hashes: { sha256 }, length } = targets.signed.targets[name]!;
    if (!sha256 || !(length <= ENTRY_LIMIT)) throw new Error(`${name} cannot be read`);
    const here = await values.getItem(entryAt(sha256));
    if (here !== null && await hashOf(new TextEncoder().encode(here)) === sha256) return here;
    const text = new TextDecoder().decode(await client.getTarget(name));
    await values.setItem(entryAt(sha256), text);
    return text;
  };
  const releases = async (prefix: string, sealed: boolean) => {
    const names = Object.keys(targets.signed.targets).filter((name) => name.startsWith(prefix));
    const found = await Promise.all(names.map(async (name) => JSON.parse(await entry(name))));
    if (found.length) validateAcceptedReleases(found);
    // Neither kind passes for the other.
    if (found.some(({ tls }) => sealed !== (tls === undefined))) throw new Error(`an entry ${prefix}* is of another kind`);
    return found;
  };
  const [service, gateway] = await Promise.all([releases("chat-", true), releases("gateway-", false)]);
  await values.setItem(ACCEPTED, String(version));
  const listed = new Set(Object.values(targets.signed.targets).map(({ hashes }) => entryAt(hashes.sha256)));
  for (const key of await values.keys()) if (key.startsWith(entryAt("")) && !listed.has(key)) await values.removeItem(key);
  return { service, gateway, expires };
}
