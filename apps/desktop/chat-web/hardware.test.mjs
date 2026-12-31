// The web app's check of the hardware, against the recorded proofs of the installed
// apps' (hardware-check/tests/cases.rs). After hardware-check/web.sh:
//
//   node --test chat-web/hardware.test.mjs                               as it is shipped
//   HARDWARE=.nsh/hardware-test node --test chat-web/hardware.test.mjs   with --test-root
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";

const desktop = path.resolve(import.meta.dirname, "..");
const built = path.resolve(desktop, process.env.HARDWARE ?? ".nsh/hardware");
const program = await import(path.join(built, "hardware_check.js"));
await program.default({ module_or_path: await readFile(path.join(built, "hardware_check_bg.wasm")) });
const { proofs, cases } = JSON.parse(gunzipSync(await readFile(path.join(desktop, "hardware-check/tests/cases.json.gz"))));
const bytes = (hex) => new Uint8Array(Buffer.from(hex, "hex"));

function answer(proof, { quote = proof.quote, collateral, now }) {
  const stated = Object.fromEntries(Object.entries({ ...proof.collateral, ...collateral }).filter(([, value]) => value !== null));
  const given = [bytes(quote), stated, BigInt(now)];
  let found;
  try {
    found = proof.root ? program.verifyTo(bytes(proof.root), ...given) : program.verify(...given);
  } catch (error) {
    // Refused, not crashed.
    assert.ok(!(error instanceof WebAssembly.RuntimeError), error);
    return null;
  }
  return { status: found.status, advisories: found.advisory_ids.sort() };
}

const choosable = "verifyTo" in program;

test("as it is shipped, the page cannot choose the root certificate", { skip: choosable && "built for tests" }, () => {
  assert.deepEqual(Object.keys(program).sort(), ["collateral", "default", "initSync", "verify"]);
});

test("every recorded proof gets its answer", () => {
  for (const each of cases) {
    const proof = proofs[each.proof];
    if (proof.root && !choosable) continue;
    assert.deepEqual(answer(proof, each), each.accepted ?? null, `${proof.name}: ${each.name}`);
  }
});
