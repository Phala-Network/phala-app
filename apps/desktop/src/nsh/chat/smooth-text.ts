import { batch, cleanup, effect, lifecycle, reduceMotion, signal, untracked } from "nsh";

/** How long what has arrived takes to show. The service sends every 100 ms, so a late piece leaves no gap. */
const DRAIN = 200;
/** The longest it may take, for a model that writes in bursts. */
const MOST = 800;
/** How much longer than the pauses of late it takes, so that the next piece is there before the last one is shown. */
const SPARE = 1.6;
/** How much of a long pause still counts at each piece after it. */
const FORGET = 0.95;
/** The pause to expect before any was seen. */
const FIRST_PAUSE = 250;
/** Another speed is taken up over this many ms. */
const EASE = 120;
/** The longest word that is waited for. */
const WORD = 24;

/**
 * What grows on the page changes up to 30 times a second, all of it in one go.
 * New words come in softly, so the eye sees no steps, and more of them would only
 * take time from scrolling.
 */
const BEAT = 28;
/** Each says whether there is more to do. */
const waiting = new Set<(now: number) => boolean>();
let frame = 0;
let last = -BEAT;
const look = () => {
  const now = performance.now();
  frame = 0;
  if (now - last >= BEAT) {
    last = now;
    batch(() => { for (const step of [...waiting]) if (!step(now)) waiting.delete(step); });
  }
  if (waiting.size) frame ||= requestAnimationFrame(look);
};
/** Runs `step` at each beat from `start` on, for as long as it says that there is more to do. */
export const onBeats = (step: (now: number) => boolean) => ({
  start() {
    waiting.add(step);
    frame ||= requestAnimationFrame(look);
  },
  stop() { waiting.delete(step); },
});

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
 * that waits is shown by the time the next one is due, and the text takes it up
 * softly. That time follows the pauses of late, as the jitter buffer of a call
 * does (WebRTC's NetEq): an even stream is shown 200 ms behind, one in bursts as
 * much later as it takes to fill its pauses. The idea of a speed from what waits
 * is that of assistant-ui's `useSmooth` (MIT).
 */
export function createPace(shown: number) {
  let at = shown;
  let length = shown;
  let speed = 0;
  let goal = 0;
  let moved = 0;
  let arrived: number | undefined;
  let pause = FIRST_PAUSE;
  return {
    arrive(to: number, now: number) {
      pause = Math.max(arrived === undefined ? 0 : now - arrived, pause * FORGET);
      arrived = now;
      goal = Math.max(0, to - at) / Math.min(MOST, Math.max(DRAIN, pause * SPARE));
      // From a standstill there is no speed to come from, and no time to lose.
      if (at >= length) [speed, moved] = [goal, now];
      [length, at] = [to, Math.min(at, to)];
    },
    /** The letters to show now. */
    move(now: number) {
      const ms = Math.max(0, now - moved);
      moved = Math.max(moved, now);
      speed += (goal - speed) * (1 - Math.exp(-ms / EASE));
      at = Math.min(length, at + speed * ms);
      return Math.floor(at);
    },
    done: () => at >= length,
  };
}

/**
 * The part of an arriving text to show now, so that it flows. For the eye alone:
 * whatever else uses the text takes the whole. A text that is there already shows
 * at once, as does one that nobody sees arrive or that follows a lost connection,
 * and at its end all of it.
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
  /** What comes next catches up: with what was written before this was shown, or while the page was hidden or the stream lost. */
  let behind = !props.fresh && untracked(props.live);
  let pace = createPace(untracked(end) ?? 0);
  const steps = onBeats((now) => {
    end.set(cutBefore(known, pace.move(now), untracked(end) ?? 0));
    return !pace.done();
  });
  effect(() => {
    const text = props.text();
    const live = props.live();
    const away = props.lost() || lifecycle() === "background";
    // Once it is written nothing of it is held back.
    const flows = live && !behind && !away && text.startsWith(known) && !reduceMotion();
    if (away) behind = true;
    else if (text !== known) behind = false;
    if (!flows) {
      steps.stop();
      end.set(live ? text.length : undefined);
      pace = createPace(text.length);
    } else if (text.length > known.length) pace.arrive(text.length, performance.now());
    known = text;
    if (flows) steps.start();
  });
  cleanup(steps.stop);
  return {
    text: () => { const at = end(); return at === undefined ? props.text() : props.text().slice(0, at); },
    /** Whether there is more to come. */
    flowing: () => end() !== undefined,
  };
}
