// Has a machine's report checked in a worker, as that keeps a processor busy for
// a moment. The worker says what it found, and the page decides what that is worth.
// Whatever keeps an answer away counts as not proven. There is no other way to one.
import { toHex, utf8 } from "./bytes";
import { NotVerified } from "./channel";
import type { ReportTranscript, Transcript } from "./web/verifier.js";

/** Of one check, with the vendor's certificates that it fetches. */
const TIME_LIMIT = 60_000;
/** For the sign of life of a worker, which otherwise answers at once. */
const SILENCE_LIMIT = 5_000;

interface Answer {
  id: number;
  /** Which build the worker is of. */
  build: string;
  /** SHA-256 of the question. */
  digest: string;
  transcript?: Transcript;
  error?: string;
}

interface Question {
  answered: (answer: Answer) => void;
  lost: (reason: string) => void;
}

interface Options {
  /** The page's own. */
  build: () => Promise<string>;
  start: () => Promise<Worker>;
  /** The page's document. A phone lets a hidden page sleep, or takes its worker away. */
  page: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;
  limit?: number;
  silence?: number;
}

export function reportCheck({ build, start, page, limit = TIME_LIMIT, silence = SILENCE_LIMIT }: Options) {
  const hidden = () => page.visibilityState === "hidden";
  let last = 0;
  let running: ReturnType<typeof begin> | undefined;

  const begin = () => {
    const questions = new Map<number, Question>();
    /** Whoever waits for a sign of life. */
    const waiting = new Set<() => void>();
    const heard = () => { for (const go of waiting) go(); };
    let spoke = false;
    const lose = (reason: string) => {
      if (running === self) running = undefined;
      heard();
      void worker.then((made) => made.terminate(), () => {});
      for (const { lost } of questions.values()) lost(reason);
      questions.clear();
    };
    const worker = start().then((made) => {
      made.onerror = made.onmessageerror = () => lose("The check of the hardware broke off.");
      made.onmessage = ({ data }: MessageEvent<Answer>) => {
        spoke = true;
        heard();
        questions.get(data.id)?.answered(data);
      };
      return made;
    });
    /** Ends once it said something, or is given up. One that never spoke may still be loading. */
    const rouse = async () => {
      if (!spoke) return;
      const made = await worker;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => lose("The check of the hardware fell silent."), silence);
        const go = () => { clearTimeout(timer); waiting.delete(go); resolve(); };
        waiting.add(go);
        made.postMessage({});
      });
    };
    const self = { worker, questions, lose, rouse };
    worker.catch(() => lose("The check of the hardware could not start."));
    return self;
  };
  /** It stays, as its file may be gone from the server after an update. */
  const thread = () => running ??= begin();
  /** A phone can take it away while the page sleeps, without a word. */
  let roused = Promise.resolve();
  page.addEventListener("visibilitychange", () => { if (!hidden() && running) roused = running.rouse(); });

  const once = async (question: string, nonce: string | null): Promise<Transcript> => {
    const [digest, own] = await Promise.all([crypto.subtle.digest("SHA-256", utf8(question)).then((hash) => toHex(new Uint8Array(hash))), build()]);
    await roused;
    const { worker, questions, lose } = thread();
    const id = ++last;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise((resolve, reject) => {
        const lost = (reason: string) => reject(new NotVerified(reason));
        questions.set(id, {
          lost,
          answered({ build, digest: checked, transcript, error }) {
            if (build !== own) lose("The page and its check are of different versions.");
            else if (checked !== digest || (transcript && transcript.nonce !== nonce)) lose("Something else was checked.");
            else if (transcript) resolve(transcript);
            else lost(error ?? "The check of the hardware found nothing.");
          },
        });
        timer = setTimeout(() => lose("The check of the hardware took too long."), limit);
        worker.then((made) => made.postMessage({ id, question }), () => {});
      });
    } finally {
      clearTimeout(timer);
      questions.delete(id);
    }
  };

  const check: ReportTranscript = async (report, nonce, options) => {
    const question = JSON.stringify({ report, nonce, options });
    let slept = hidden();
    const noticed = () => { slept ||= hidden(); };
    page.addEventListener("visibilitychange", noticed);
    try {
      const found = await once(question, nonce);
      if (!found.hardwareUnchecked || !slept) return found;
    } catch (error) {
      if (!slept) throw error;
    } finally {
      page.removeEventListener("visibilitychange", noticed);
    }
    // That says nothing about the machine: once more, when somebody looks.
    if (hidden()) await new Promise<void>((resolve) => {
      const shown = () => {
        if (hidden()) return;
        page.removeEventListener("visibilitychange", shown);
        resolve();
      };
      page.addEventListener("visibilitychange", shown);
    });
    return once(question, nonce);
  };
  return { check, /** Starts it before it is needed. */ ready: () => void thread() };
}
