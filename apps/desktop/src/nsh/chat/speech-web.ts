// Recording in a browser. The page around the app does it (`host.js`): the app has no microphone.
import { host } from "nsh";
import type { MicrophoneTrouble, Speech } from "./dictation";

/** The page's message is one of these. */
const troubled = (error: unknown): never => { throw Object.assign(new Error("No recording."), { code: (error as Error).message as MicrophoneTrouble }); };

export const speech: Speech = {
  async record({ level, ended }) {
    const stops = [host.on<number>("microphone.level", level), host.on("microphone.ended", ended)];
    const quiet = () => stops.forEach((stop) => stop());
    // The browser may ask the user first, who takes the time that takes.
    await host.call("microphone.start", undefined, { timeout: 0 }).catch((error) => { quiet(); troubled(error); });
    return {
      async stop() {
        quiet();
        const { type, data } = await host.call<{ type: string; data: string }>("microphone.stop").catch(troubled);
        return { type, data: Uint8Array.from(atob(data), (letter) => letter.charCodeAt(0)) };
      },
      cancel() {
        quiet();
        host.post("microphone.cancel");
      },
    };
  },
};
