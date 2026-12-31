// Voices of an app: `LocalVoices` of the module `chat-host`, which are the system's own on iPhone and Mac.
import { effect, lifecycle } from "nsh";
import type { Voices } from "./read-aloud";

export interface LocalVoices {
  languages: () => Promise<string[]>;
  setSpeed: (speed: number) => void;
  speak: (utterances: string) => Promise<void>;
  stop: () => void;
}

export const nativeVoices = (local: LocalVoices): Voices => ({
  // The user adds and removes voices in the system's settings, so outside the app.
  watch(change) {
    let stopped = false;
    effect(() => {
      if (lifecycle() === "active" && !stopped) void local.languages().then((languages) => { if (!stopped) change(languages); }, () => {});
    });
    return () => { stopped = true; };
  },
  setSpeed: (speed) => local.setSpeed(speed),
  speak(utterances, signal) {
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const stop = () => { local.stop(); resolve(); };
      signal.addEventListener("abort", stop, { once: true });
      local.speak(JSON.stringify(utterances)).then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
    });
  },
});
