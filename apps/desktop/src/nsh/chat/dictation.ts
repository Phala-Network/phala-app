// Speech to text for the message field: one recording at a time, for the whole page.
import { cleanup, signal } from "nsh";
import { ChatError, type ChatErrorKind, type Receipt, type Recording, type Transcript, type Verification } from "./engine/types";

/** Why there is no recording. `denied`: the user or the system does not allow the microphone. `unavailable`: there is none. */
export type MicrophoneTrouble = "denied" | "unavailable" | "failed";

/** For hosts whose errors carry only a message, which then is a `MicrophoneTrouble`. */
export const microphoneError = (error: unknown): never => { throw Object.assign(new Error("There is no recording."), { code: (error as Error).message }); };

export interface SpeechEvents {
  /** How loud it is, from 0 to 1, about ten times a second. */
  level: (value: number) => void;
  /** The recording ended by itself, as for a call or a microphone taken off. What was said before is kept. */
  ended: () => void;
}

export interface Take<T> {
  stop: () => Promise<T>;
  /** Forgets the recording. Also after `stop`. */
  cancel: () => void;
}

/** What a platform does for dictation. Sound rests only in memory. A rejection has a `MicrophoneTrouble` as its `code`. */
export interface Speech {
  /** Resolves once the microphone is on. */
  record: (on: SpeechEvents) => Promise<Take<Recording>>;
  /** Where the system itself turns speech into text, and nothing leaves the device. */
  local?: {
    /** `missing`: the system can get the language with `prepare`. */
    state: (language: string) => Promise<"ready" | "missing" | "unavailable">;
    prepare: (language: string) => Promise<void>;
    transcribe: (language: string, on: SpeechEvents) => Promise<Take<string>>;
  };
}

/** In seconds. As WAV it is a little less than the 10 MiB that the service takes. */
const LONGEST = 300;
/** How many levels are shown. */
const LEVELS = 40;

export type DictationState =
  | { step: "starting" | "writing" }
  | { step: "recording"; seconds: number; levels: readonly number[] }
  /** With `again` the recording is still there. */
  | { step: "failed"; reason: MicrophoneTrouble | ChatErrorKind; again?: () => void };

export type Dictation = ReturnType<typeof createDictation>;

export function createDictation(options: {
  speech?: Speech;
  /** The language of the app, for speech that the device itself writes down. */
  language: () => string;
  /** The model at the service that turns recordings into text, while there is one. */
  model: () => string | undefined;
  transcribe: (recording: Recording, signal: AbortSignal) => Promise<Transcript>;
  check: (receipt: Receipt, model: string, signal: AbortSignal) => Promise<Verification>;
  now?: () => number;
}) {
  const { speech } = options;
  const now = options.now ?? Date.now;
  const state = signal<DictationState | undefined>(undefined);
  const local = signal(false);
  /** Whether the device itself can do it, once known. */
  const capable = signal(false);
  void speech?.local?.state(options.language()).then((found) => capable.set(found !== "unavailable"), () => {});
  let abort = new AbortController();
  let take: Take<Recording | string> | undefined;
  let finish = async () => {};

  const end = () => {
    abort.abort();
    take?.cancel();
    take = undefined;
    state.set(undefined);
  };
  cleanup(end);

  const start = async (land: (text: string, proven: boolean) => void) => {
    if (!speech || state()) return;
    abort = new AbortController();
    const { signal: over } = abort;
    const fail = (error: unknown, again?: () => void) => {
      if (over.aborted) return;
      const { code } = error as { code?: unknown };
      const reason = error instanceof ChatError ? error.kind : code === "denied" || code === "unavailable" ? code : "failed";
      state.set({ step: "failed", reason, again });
    };
    const done = (text: string, proven: boolean) => {
      if (over.aborted) return;
      end();
      land(text.trim(), proven);
    };
    const send = async (recording: Recording) => {
      state.set({ step: "writing" });
      try {
        const model = options.model();
        const { text, receipt } = await options.transcribe(recording, over);
        const proof = receipt && model ? await options.check(receipt, model, over).catch(() => undefined) : undefined;
        done(text, proof?.state === "verified");
      } catch (error) {
        fail(error, () => void send(recording));
      }
    };
    const stop = async () => {
      if (over.aborted || state()?.step !== "recording") return;
      state.set({ step: "writing" });
      try {
        const result = await take!.stop();
        if (over.aborted) return;
        if (typeof result === "string") done(result, true);
        else await send(result);
      } catch (error) {
        fail(error);
      }
    };
    let began = 0;
    const on: SpeechEvents = {
      level(value) {
        const before = state();
        if (over.aborted || before?.step !== "recording") return;
        const seconds = Math.floor((now() - began) / 1000);
        state.set({ step: "recording", seconds, levels: [...before.levels, value].slice(-LEVELS) });
        if (seconds >= LONGEST) void stop();
      },
      ended: () => void stop(),
    };

    state.set({ step: "starting" });
    try {
      const found = await speech.local?.state(options.language());
      // The service does it until the system has the language.
      if (found === "missing") {
        const prepared = speech.local!.prepare(options.language());
        if (options.model()) prepared.catch(() => {});
        else await prepared;
      }
      if (over.aborted) return;
      const here = found === "ready" || (found === "missing" && !options.model());
      local.set(here);
      const begun = here ? await speech.local!.transcribe(options.language(), on) : await speech.record(on);
      if (over.aborted) return begun.cancel();
      take = begun;
      began = now();
      state.set({ step: "recording", seconds: 0, levels: [] });
      finish = stop;
    } catch (error) {
      fail(error);
    }
  };

  return {
    state,
    /** Whether this device writes the text itself. Else the service does. */
    local: () => local(),
    available: () => Boolean(speech) && (capable() || Boolean(options.model())),
    start,
    /** Ends the recording and turns it into text. */
    stop: () => finish(),
    /** Forgets the recording. */
    cancel: end,
  };
}
