import { cleanup, effect, lifecycle, reduceMotion, signal, untracked } from "nsh";

/** How long what has arrived may take to show. The service sends every 100 ms, so a late piece leaves no gap. */
const DRAIN = 200;
/** The longest word that is waited for. */
const WORD = 24;

/** Letters of scripts that put spaces between words. */
const LETTER = /^(?![\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}])[\p{L}\p{M}\p{N}_'’]/u;
/** Belongs to the character before it: accents, skin tones, and the parts of joined emoji and of flags. */
const JOINED = /^[\p{M}\u200d\u{1f3fb}-\u{1f3ff}\u{e0020}-\u{e007f}]/u;
const FLAG = /^[\u{1f1e6}-\u{1f1ff}]/u;
const FLAGS_BEFORE = /[\u{1f1e6}-\u{1f1ff}]+$/u;
const EMOJI = /^[\p{Extended_Pictographic}\u200d\ufe0f\u{1f3fb}-\u{1f3ff}\u{1f1e6}-\u{1f1ff}]/u;
/** Markdown gives them a meaning by their number. */
const MARK = /^[*_`~#$|=-]/;
/** The start of a source's number. */
const SOURCE = /\[\d{0,3}$/;

/** The character that ends at this place. */
function before(text: string, at: number): string {
  const low = text.charCodeAt(at - 1);
  return text.slice(low >= 0xdc00 && low <= 0xdfff ? at - 2 : at - 1, at);
}

/** Whether a character of what the reader sees ends here. */
function endsCharacter(text: string, at: number): boolean {
  const last = before(text, at);
  if (/^[\ud800-\udbff]$/.test(last) || last === "\u200d") return false;
  const next = text.slice(at, at + 2);
  if (FLAG.test(next)) return (FLAGS_BEFORE.exec(text.slice(Math.max(0, at - 64), at))?.[0].length ?? 0) % 4 === 0;
  return !JOINED.test(next);
}

/** Whether a word, a mark of Markdown or a source's number ends here. At the end of what has arrived, more of it may come. */
function endsWord(text: string, at: number): boolean {
  if (!endsCharacter(text, at)) return false;
  const last = before(text, at);
  const next = text.slice(at, at + 2);
  if (last === "\\" || (SOURCE.test(text.slice(Math.max(0, at - 4), at)) && /^[\d\]]?$/.test(next.slice(0, 1)))) return false;
  if (!next) return !LETTER.test(last) && !MARK.test(last) && !EMOJI.test(last);
  return !(LETTER.test(last) && LETTER.test(next)) && !(MARK.test(last) && next[0] === last);
}

/** The last place up to `at`, and not before `from`, where a text that still grows can be cut. */
export function cutBefore(text: string, at: number, from: number): number {
  const least = Math.max(from, at - WORD);
  for (let place = at; place > least; place--) if (endsWord(text, place)) return place;
  // A long word shows as it comes, and a word that begins later waits.
  if (least === from) return from;
  for (let place = at; place > from; place--) if (endsCharacter(text, place)) return place;
  return from;
}

/**
 * How much of an arriving text to show. Each arrival sets the speed at which all
 * that waits is shown within `DRAIN`, as assistant-ui's `useSmooth` (MIT) does in
 * each frame: set once, the speed is even while the pieces arrive evenly, and it
 * follows theirs, so the wait never grows.
 */
export function createPace(shown: number) {
  let from = shown;
  let to = shown;
  let since = 0;
  const at = (now: number) => from + (to - from) * Math.min(1, Math.max(0, now - since) / DRAIN);
  return {
    arrive(length: number, now: number) {
      from = Math.min(at(now), length);
      to = length;
      since = now;
    },
    at: (now: number) => Math.floor(at(now)),
    done: (now: number) => now - since >= DRAIN,
  };
}

/**
 * The part of an arriving text to show now, so that it flows. For the eye alone:
 * whatever else uses the text takes the whole. A text that is there already shows
 * at once, as does one that nobody sees arrive or that follows a lost connection.
 */
export function smoothText(props: {
  text: () => string;
  /** Whether more of it will come. */
  live: () => boolean;
  /** Whether it begins now, in front of the reader. */
  fresh: boolean;
  /** Whether its stream is lost for now. */
  lost: () => boolean;
}) {
  /** Nothing for the whole text. */
  const end = signal<number | undefined>(untracked(() => props.live() ? props.fresh && !reduceMotion() ? 0 : props.text().length : undefined));
  let known = props.fresh ? "" : untracked(props.text);
  let wasLive = untracked(props.live);
  /** What comes next catches up: with what was written before this was shown, or while the page was hidden or the stream lost. */
  let behind = !props.fresh && wasLive;
  let pace = createPace(untracked(end) ?? 0);
  let frame = 0;
  const step = () => {
    const now = performance.now();
    const live = untracked(props.live);
    const from = untracked(end) ?? 0;
    const at = pace.at(now);
    const over = pace.done(now);
    if (over && !live) end.set(undefined);
    else {
      end.set(cutBefore(known, at, from));
      if (!over) frame = requestAnimationFrame(step);
    }
  };
  effect(() => {
    const text = props.text();
    const live = props.live();
    const away = props.lost() || lifecycle() === "background";
    const flows = wasLive && !behind && !away && text.startsWith(known) && !reduceMotion();
    if (away) behind = true;
    else if (text !== known) behind = false;
    wasLive = live;
    cancelAnimationFrame(frame);
    if (!flows) {
      end.set(live ? text.length : undefined);
      pace = createPace(text.length);
    } else if (text.length > known.length) pace.arrive(text.length, performance.now());
    known = text;
    if (flows) frame = requestAnimationFrame(step);
  });
  cleanup(() => cancelAnimationFrame(frame));
  return {
    text: () => { const at = end(); return at === undefined ? props.text() : props.text().slice(0, at); },
    /** Whether there is more to show or to come. */
    flowing: () => end() !== undefined,
  };
}
