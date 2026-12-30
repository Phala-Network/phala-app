// Recording in an app. Rust holds the sound: `chat-recorder`. On iPhone and Mac
// the system itself can write it down: `apple-speech`.
import { microphoneError, type Speech, type SpeechEvents, type Take } from "./dictation";

/** The commands of the app's host. */
export interface Microphone {
  start: () => Promise<void>;
  /** Null once the recording has ended. */
  level: () => number | null;
  stop: () => Promise<Uint8Array>;
  cancel: () => Promise<void>;
}

/** `LocalSpeech` of the module `chat-host`. */
export interface LocalSpeech {
  state: (language: string) => Promise<string>;
  prepare: (language: string) => Promise<void>;
  /** Ends the recording of the microphone and gives its text. */
  stop: (language: string) => Promise<string>;
}

/** Records until `finish` makes something of it. */
async function record<T>(microphone: Microphone, { level, ended }: SpeechEvents, finish: () => Promise<T>): Promise<Take<T>> {
  await microphone.start().catch(microphoneError);
  const timer = setInterval(() => {
    const value = microphone.level();
    if (value !== null) return level(value);
    clearInterval(timer);
    ended();
  }, 100);
  return {
    stop() {
      clearInterval(timer);
      return finish().catch(microphoneError);
    },
    cancel() {
      clearInterval(timer);
      void microphone.cancel().catch(() => {});
    },
  };
}

export const nativeSpeech = (microphone: Microphone, local?: LocalSpeech): Speech => ({
  record: (on) => record(microphone, on, async () => ({ type: "audio/wav", data: new Uint8Array(await microphone.stop()) })),
  local: local && {
    async state(language) {
      const state = await local.state(language);
      return state === "ready" || state === "missing" ? state : "unavailable";
    },
    prepare: local.prepare,
    transcribe: (language, on) => record(microphone, on, () => local.stop(language)),
  },
});
