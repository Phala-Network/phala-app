// Reads a reply aloud: one at a time, for the whole app.
import { cleanup, effect, lifecycle, signal, untracked } from "nsh";
import { sourcesOf, textOf } from "./engine/tree";
import type { AssistantMessage } from "./engine/types";
import { t } from "./i18n";
import { lockAfter, readingSpeed } from "./preferences";
import { mainLanguage, utterancesOf } from "./utterances";

/** What is said with one voice. */
export interface Utterance {
  /** Plain words, a few sentences at most. */
  text: string;
  /** A language as BCP 47 names it, without a region: `en`, `zh`. */
  language: string;
}

/**
 * The voices of a platform. Only those that run on the device and need no
 * network: a reply is secret, and a remote voice would send it away. A voice
 * that cannot be told to be one of those counts as remote.
 */
export interface Voices {
  /**
   * Tells the languages there are such voices for, as BCP 47 tags with or
   * without a region: soon after the call, and again whenever the voices change.
   * None: an empty list. Returns how to stop.
   */
  watch: (change: (languages: readonly string[]) => void) => () => void;
  /** A multiple of the voice's own speed, 1 until it is set. It holds from the next utterance on. */
  setSpeed: (speed: number) => void;
  /**
   * Says the utterances one after another, each with a voice for its language:
   * the one the user set in the system for it, else the one for the user's region,
   * else any. It looks the voice up when the utterance's turn comes, and rejects
   * if there is none by then; it never takes a remote one.
   *
   * - Resolves when the last one was said, and at once, silent, when `signal` aborts.
   * - Rejects when it cannot go on, as for a call that takes the sound.
   * - Goes on while the app is in the background or the screen is off.
   * - Called again only after the call before it was aborted or is over.
   * - Writes no text to a log or a file.
   */
  speak: (utterances: readonly Utterance[], signal: AbortSignal) => Promise<void>;
}

/** The part of a tag that says the language. */
const primary = (tag: string) => tag.toLowerCase().split(/[-_]/)[0]!;

export type ReadAloud = ReturnType<typeof createReadAloud>;

export function createReadAloud(voices: Voices | undefined, failed: () => void, away = () => lifecycle() === "background") {
  const languages = signal<ReadonlySet<string>>(new Set());
  /** The reply being read, and whether it is still in front of the user. */
  const current = signal<{ id: string; shown: (id: string) => boolean } | undefined>(undefined);
  let reading = new AbortController();
  const stop = () => {
    reading.abort();
    current.set(undefined);
  };
  if (voices) cleanup(voices.watch((tags) => languages.set(new Set(tags.map(primary)))));
  if (voices) effect(() => voices.setSpeed(Number(readingSpeed.value())));
  cleanup(stop);
  effect(() => {
    const now = current();
    // Without the app's lock it goes on with the screen off. Who turned that on wants nobody to hear their chats.
    const locked = lockAfter.value() !== "off" && away();
    if (now && (locked || !now.shown(now.id))) untracked(stop);
  });

  return {
    /** Whether there is a voice at all. */
    offered: () => languages().size > 0,
    isReading: (id: string) => current()?.id === id,
    /** Whether one of these is being read. */
    isReadingIn: (messages: readonly { id: string }[]) => messages.some(({ id }) => current()?.id === id),
    /** Whether there is a voice for most of the reply. */
    available: (message: AssistantMessage) => languages().has(mainLanguage(textOf(message))),
    stop,
    /** Reads a reply in place of any other, until its end or until `shown` says that the user has it no longer in front of them. */
    start(message: AssistantMessage, shown: (id: string) => boolean) {
      if (!voices) return;
      stop();
      const mine = reading = new AbortController();
      current.set({ id: message.id, shown });
      const utterances = utterancesOf(textOf(message), sourcesOf(message), languages(), primary(t("language.tag")));
      voices.speak(utterances, mine.signal).then(() => { if (!mine.signal.aborted) stop(); }, () => {
        if (mine.signal.aborted) return;
        stop();
        failed();
      });
    },
  };
}
