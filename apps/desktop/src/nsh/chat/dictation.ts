// Speech to text for the message field: one recording at a time, for the whole page.
import { cleanup, effect, signal, untracked } from "nsh";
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
export const LONGEST = 300;
/** The time that one level stands for, in milliseconds. */
export const LEVEL_TIME = 100;

export type DictationState =
  | { step: "starting" | "writing" }
  /** `levels` holds one for each `LEVEL_TIME` since `began`. */
  | { step: "recording"; began: number; levels: readonly number[] }
  /** With `again` the recording is still there. */
  | { step: "failed"; reason: MicrophoneTrouble | ChatErrorKind; again?: () => void };

/** The field that somebody dictates into: a chat's id, or a symbol for a field that belongs to none. */
export type DictationField = string | symbol;

export interface Dictated {
  text: string;
  /** Whether it is proven where the text was made. */
  proven: boolean;
  /** Whether the user wants it sent at once. */
  send: boolean;
  /** Whether it ended because it was as long as one can be. */
  full: boolean;
}

export interface Dictation {
  field: DictationField;
  state: () => DictationState;
  /** Ends the recording and turns it into text. */
  finish: (send: boolean) => void;
  /** The field goes out of sight: the microphone goes off, and what was said is kept. */
  leave: () => void;
  /** Forgets the recording. */
  cancel: () => void;
}

/** Puts what was said after what is written. Chinese has no spaces between sentences. */
export const withSpoken = (written: string, spoken: string) => `${written}${/[^\s\u3000-\u9fff\uff00-\uffef]$/.test(written) ? " " : ""}${spoken}`;

export type Dictations = ReturnType<typeof createDictations>;

export function createDictations(options: {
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
  const all = signal<readonly Dictation[]>([]);
  /** What the device itself can do, once known. */
  const found = signal<"ready" | "missing" | "unavailable">("unavailable");
  effect(() => { void speech?.local?.state(options.language()).then(found.set, () => {}); });
  /** Whether this device writes the text itself. The service does it until the system has the language. */
  const local = () => found() === "ready" || (found() === "missing" && !options.model());
  /** There is one microphone. */
  const busy = () => all().some(({ state }) => state().step !== "failed");
  const forget = (fields?: readonly DictationField[]) => untracked(all).filter(({ field }) => !fields || fields.includes(field)).forEach(({ cancel }) => cancel());
  cleanup(() => forget());

  const start = async (field: DictationField, land: (dictated: Dictated) => void) => {
    if (!speech || untracked(busy)) return;
    const abort = new AbortController();
    const { signal: over } = abort;
    const state = signal<DictationState>({ step: "starting" });
    let take: Take<Recording | string> | undefined;
    const cancel = () => {
      abort.abort();
      take?.cancel();
      all.update((others) => others.filter((other) => other !== dictation));
    };
    const fail = (error: unknown, again?: () => void) => {
      if (over.aborted) return;
      const { code } = error as { code?: unknown };
      const reason = error instanceof ChatError ? error.kind : code === "denied" || code === "unavailable" ? code : "failed";
      state.set({ step: "failed", reason, again });
    };
    const done = (text: string, proven: boolean, send: boolean, full: boolean) => {
      if (over.aborted) return;
      cancel();
      land({ text: text.trim(), proven, send, full });
    };
    const transcribe = async (recording: Recording, send: boolean, full: boolean) => {
      state.set({ step: "writing" });
      try {
        const model = options.model();
        const { text, receipt } = await options.transcribe(recording, over);
        const proof = receipt && model ? await options.check(receipt, model, over).catch(() => undefined) : undefined;
        done(text, proof?.state === "verified", send, full);
      } catch (error) {
        // Later it may not be wanted at once any more.
        fail(error, () => void transcribe(recording, false, full));
      }
    };
    const finish = async (send: boolean, full = false) => {
      if (over.aborted || state().step !== "recording") return;
      state.set({ step: "writing" });
      try {
        const result = await take!.stop();
        if (over.aborted) return;
        if (typeof result === "string") done(result, true, send, full);
        else await transcribe(result, send, full);
      } catch (error) {
        fail(error);
      }
    };
    const on: SpeechEvents = {
      level(value) {
        const before = state();
        if (over.aborted || before.step !== "recording") return;
        const time = now() - before.began;
        const missing = Math.floor(time / LEVEL_TIME) + 1 - before.levels.length;
        if (missing > 0) state.set({ ...before, levels: [...before.levels, ...Array<number>(missing).fill(value)] });
        if (time >= LONGEST * 1000) void finish(false, true);
      },
      ended: () => void finish(false),
    };
    const dictation: Dictation = {
      field, state, cancel,
      finish: (send) => void finish(send),
      leave: () => state().step === "starting" ? cancel() : void finish(false),
    };

    all.update((others) => [...others, dictation]);
    try {
      // Awaited in any case: what the recording listens to must not belong to the button that was pressed, which goes away.
      found.set(await speech.local?.state(options.language()) ?? "unavailable");
      // Decided once: a model that comes while the language is fetched changes nothing.
      const here = untracked(local);
      if (untracked(found) === "missing") {
        const prepared = speech.local!.prepare(options.language());
        if (here) await prepared;
        else prepared.catch(() => {});
      }
      if (over.aborted) return;
      const begun = here ? await speech.local!.transcribe(options.language(), on) : await speech.record(on);
      if (over.aborted) return begun.cancel();
      take = begun;
      state.set({ step: "recording", began: now(), levels: [] });
    } catch (error) {
      fail(error);
    }
  };

  return {
    /** That of the field that `is` it. */
    of: (is: (field: DictationField) => boolean) => all().find(({ field }) => is(field)),
    available: () => Boolean(speech) && (found() !== "unavailable" || Boolean(options.model())),
    local, busy, start,
    /** Forgets what is said for these fields, or for all. */
    forget,
  };
}
