// Voices in a browser. The page around the app has them (`host.js`).
import { host } from "nsh";
import type { Voices } from "./read-aloud";

export const voices: Voices = {
  watch(change) {
    const stop = host.on<string[]>("voices.changed", change);
    void host.call<string[]>("voices.languages").then(change, () => {});
    return stop;
  },
  setSpeed: (speed) => host.post("voices.speed", speed),
  speak: (utterances, signal) => new Promise((resolve, reject) => {
    if (signal.aborted) return resolve();
    // Not every browser says when a voice was stopped.
    signal.addEventListener("abort", () => { host.post("voices.stop"); resolve(); });
    host.call<void>("voices.speak", utterances, { timeout: 0 }).then(resolve, reject);
  }),
};
