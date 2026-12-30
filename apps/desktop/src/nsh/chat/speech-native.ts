// Recording in the desktop app on Windows and Linux. Rust holds the sound: `ext/pap-host/src/recorder.rs`.
import { microphoneError, type Speech } from "./dictation";

/** The commands of the desktop's host. */
export interface Microphone {
  start: () => Promise<void>;
  /** Null once the recording has ended. */
  level: () => number | null;
  stop: () => Promise<Uint8Array>;
  cancel: () => Promise<void>;
}

export const nativeSpeech = (microphone: Microphone): Speech => ({
  async record({ level, ended }) {
    await microphone.start().catch(microphoneError);
    const timer = setInterval(() => {
      const value = microphone.level();
      if (value !== null) return level(value);
      clearInterval(timer);
      ended();
    }, 100);
    return {
      async stop() {
        clearInterval(timer);
        return { type: "audio/wav", data: new Uint8Array(await microphone.stop().catch(microphoneError)) };
      },
      cancel() {
        clearInterval(timer);
        void microphone.cancel().catch(() => {});
      },
    };
  },
});
