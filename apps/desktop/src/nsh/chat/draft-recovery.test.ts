import { expect, open, test } from "nsh/test";
import type { SimulationOptions } from "./draft-recovery";

async function simulate(options: SimulationOptions) {
  const app = await open("./draft-recovery.ts", { clock: { time: 1_700_000_000_000 }, storage: { options: JSON.stringify(options) } });
  await app.waitUntil(() => Boolean(app.storage().result), { timeout: 120_000 });
  expect(JSON.parse(app.storage().result ?? "")).toEqual({ failed: 0, kinds: { noPicture: 0, undead: 0, bare: 0, unnoted: 0, untold: 0, lost: 0, sentTwice: 0, unwanted: 0, back: 0, shownTwice: 0, oneId: 0, stranded: 0, twoOwners: 0 }, first: [] });
}

test("a refused draft reaches the other window even if an older read finishes after the handoff fails", () =>
  simulate({ windows: 2, steps: 0, retry: true }), 120_000);

for (const [name, options] of [
  ["one window", { windows: 1, faults: false }],
  ["one window on a device that fails", { windows: 1 }],
  ["two windows", { windows: 2 }],
  ["three windows on a healthy device", { faults: false }],
  ["three windows on a device that fails", {}],
  ["three windows that are frozen and come back", { faults: false, freezes: true }],
  ["a device that does not answer, and two windows", { windows: 2, hangs: true }],
] as const) {
  test(`random writing, sending and closing loses nothing and sends nothing twice: ${name}`, () => simulate(options), 120_000);
}
