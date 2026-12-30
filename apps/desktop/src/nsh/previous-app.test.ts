import { expect, test } from "nsh/test";
import { checkPreviousApp, offerReplacement, previousAppRunning } from "./previous-app";

function previousApp(status: "absent" | "idle" | "running") {
  let replaced = 0;
  return {
    status: async () => status,
    replace: async () => { replaced++; },
    takeLoginQuestion: async () => false,
    replaced: () => replaced,
  };
}

test("only a previous copy whose service runs is named as the problem, and it can still be replaced", async () => {
  for (const status of ["absent", "idle"] as const) {
    await checkPreviousApp(previousApp(status), async () => false);
    expect(previousAppRunning()).toBe(false);
  }
  const previous = previousApp("running");
  await checkPreviousApp(previous, async () => false);
  expect(previousAppRunning()).toBe(true);
  expect(previous.replaced()).toBe(0);
  await offerReplacement(previous, async () => true);
  expect(previous.replaced()).toBe(1);
});
