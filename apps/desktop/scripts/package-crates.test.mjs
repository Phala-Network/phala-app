import assert from "node:assert/strict";
import { test } from "node:test";
import { unauditedCrates } from "./package-crates.mjs";

const crate = (name, version, rest = "") => `[[package]]\nname = "${name}"\nversion = "${version}"\n${rest}`;
const fetched = (version, sum = "aa") => crate("zip", version, `source = "registry+https://example.test"\nchecksum = "${sum}"\ndependencies = [\n "crc",\n]\n`);

test("names a crate of another version or content, not our own", () => {
  const audited = [crate("pap-host", "1.0.0"), fetched("9.0.0")].join("\n");
  assert.deepEqual(unauditedCrates(audited.replaceAll("\n", "\r\n"), [crate("pap-host", "1.1.0"), fetched("9.0.0")].join("\n")), []);
  assert.equal(unauditedCrates(audited, fetched("9.0.1")).length, 1);
  assert.equal(unauditedCrates(audited, fetched("9.0.0", "bb")).length, 1);
});
