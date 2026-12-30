// A release list as its holders and CI would sign it, with keys of its own.
import { createHash, generateKeyPairSync, sign } from "node:crypto";

const pair = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { privateKey, public: publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex") };
};
/** The canonical JSON of TUF. */
const canonical = (value) => Array.isArray(value) ? `[${value.map(canonical)}]`
  : value && typeof value === "object" ? `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)}}` : JSON.stringify(value);
const inDays = (days) => new Date(Date.now() + days * 86_400_000).toISOString().replace(/\.\d+Z/, "Z");

export function signedList() {
  const keys = { one: pair(), two: pair(), ci: pair(), "new ci": pair() };
  /** What the host serves, by its path. */
  const files = new Map();
  const signed = (type, version, days, content, by) => {
    const metadata = { _type: type, spec_version: "1.0.31", version, expires: inDays(days), ...content };
    return JSON.stringify({ signed: metadata, signatures: by.map((id) => ({ keyid: id, sig: sign(null, Buffer.from(canonical(metadata)), keys[id].privateKey).toString("hex") })) });
  };
  const root = (version, ci = "ci") => signed("root", version, 300, {
    consistent_snapshot: true,
    keys: Object.fromEntries(["one", "two", ci].map((id) => [id, { keytype: "ed25519", scheme: "ed25519", keyval: { public: keys[id].public } }])),
    roles: Object.fromEntries(["root", "targets", "snapshot", "timestamp"].map((role) => [role, ["root", "targets"].includes(role) ? { keyids: ["one", "two"], threshold: 2 } : { keyids: [ci], threshold: 1 }])),
  }, ["one", "two"]);
  return {
    files, root,
    /** `entries` by name. `version` is that of the entries, `newest` that of what CI signs. */
    publish(version, entries, { newest = version, by = "ci", holders = ["one", "two"], days = 30 } = {}) {
      const targets = {};
      for (const [name, entry] of Object.entries(entries)) {
        const text = typeof entry === "string" ? entry : JSON.stringify(entry);
        const sha256 = createHash("sha256").update(text).digest("hex");
        targets[name] = { length: Buffer.byteLength(text), hashes: { sha256 } };
        files.set(`targets/${sha256}.${name}`, text);
      }
      files.set(`metadata/${version}.targets.json`, signed("targets", version, days, { targets }, holders));
      files.set(`metadata/${newest}.snapshot.json`, signed("snapshot", newest, 7, { meta: { "targets.json": { version } } }, [by]));
      files.set("metadata/timestamp.json", signed("timestamp", newest, 3, { meta: { "snapshot.json": { version: newest } } }, [by]));
    },
  };
}
