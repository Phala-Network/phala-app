import { expect, test } from "nsh/test";
import { UNAVAILABLE_STATE } from "../shared/contracts";
import { followPreviousApp, previousAppRunning, replaceRunning } from "./previous-app";
import { applyState } from "./session";

for (const after of ["idle", "absent"] as const) {
  test(`the previous copy is named and replaced only while its service runs, then ${after}`, async () => {
    let status: "absent" | "idle" | "running" = "running";
    let replaced = 0;
    let offers = 0;
    const previous = {
      status: async () => status,
      replace: async () => { replaced++; },
      takeLoginQuestion: async () => false,
    };
    const answer = (confirmed: boolean) => async () => { offers++; return confirmed; };
    const unavailable = (error: string) => applyState(Promise.resolve({ ...UNAVAILABLE_STATE, error }));

    followPreviousApp(previous);
    await unavailable("Another installation");
    await Promise.resolve();
    expect(previousAppRunning()).toBe(true);
    await replaceRunning(previous, answer(false));
    expect(replaced).toBe(0);
    await replaceRunning(previous, answer(true));
    expect(replaced).toBe(1);

    status = after;
    await unavailable("Stopped");
    await Promise.resolve();
    expect(previousAppRunning()).toBe(false);

    // Stopped without a report: read again before the offer.
    status = "running";
    await unavailable("Another installation");
    await Promise.resolve();
    status = after;
    await replaceRunning(previous, answer(true));
    expect(previousAppRunning()).toBe(false);
    expect([offers, replaced]).toEqual([2, 1]);
  });
}
