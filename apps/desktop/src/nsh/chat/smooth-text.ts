import { batch, cleanup, computed, effect, lifecycle, reduceMotion, signal, untracked } from "nsh";

/** How far the text that shows is behind, in ms. The service sends every 100 ms, so a late piece leaves no gap. */
const LEAST = 200;
/** The farthest, for a model that writes in bursts. */
const MOST = 800;
/** How much longer than the pauses of late that is. */
const SPARE = 1.8;
/** How much of a long pause still counts at each piece after it. */
const FORGET = 0.95;
/** Between two pieces, before any pause was seen. */
const USUAL = 100;
/** The speed of the model is that of about so many ms. */
const LATELY = 1500;
/** Until it has written for so long there is no telling it. */
const UNKNOWN = 300;
/** A wrong distance to what has arrived is put right over about this time, too slowly to be seen. */
const SETTLE = 800;
/** How long the rest takes to run out once all is written. */
const RUN_OUT = 250;
/** Another speed is taken up over this many ms. */
const EASE = 120;
/** The longest word that is waited for. */
const WORD = 24;

/** What grows on the page changes in each frame, all of it in one go, but no more than about 60 times a second. */
const BEAT = 12;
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
 * How much of an arriving text to show. It goes at the speed at which the model has
 * written of late, pauses included, so neither the size of a piece nor a late one shows
 * in it. How far behind it goes follows those pauses, as the jitter buffer of a call
 * does (WebRTC's NetEq). That the speed of arrival leads is the idea of Hugging Face's
 * chat-ui (Apache-2.0) and LobeHub's streamdown (MIT).
 */
export function createPace(shown: number) {
  let at = shown;
  let length = shown;
  let speed = 0;
  let goal = 0;
  let moved = 0;
  let arrived: number | undefined;
  let pause = USUAL;
  /** The letters and the time that count for the speed of the model, the latest most. */
  let letters = 0;
  let time = 0;
  return {
    arrive(to: number, now: number) {
      const gap = arrived === undefined ? USUAL : now - arrived;
      const kept = Math.exp(-gap / LATELY);
      arrived = now;
      letters = letters * kept + Math.max(0, to - length);
      time = time * kept + gap;
      pause = Math.max(gap, pause * FORGET);
      const behind = Math.min(MOST, Math.max(LEAST, pause * SPARE));
      const waits = Math.max(0, to - at);
      const rate = letters / time;
      goal = time < UNKNOWN ? waits / behind : Math.min(waits / USUAL, Math.max(rate / 4, rate + (waits - rate * behind) / SETTLE));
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
    /** No more will come. */
    finish() { speed = goal = Math.max(speed, (length - at) / RUN_OUT); },
    done: () => at >= length,
  };
}

/**
 * The part of an arriving text to show now, so that it flows. For the eye alone:
 * whatever else uses the text takes the whole. A text that is there already shows
 * at once, as does one that nobody sees arrive or that follows a lost connection.
 * At its end the rest runs out, or is there at once if it was stopped or broke off.
 */
export function smoothText(props: {
  text: () => string;
  /** Whether more of it will come. */
  live: () => boolean;
  /** Whether it begins now, in front of the reader. */
  fresh: boolean;
  /** Whether its stream is lost for now. */
  lost: () => boolean;
  /** Once no more will come: whether it ended by itself, with nothing below it. */
  complete?: () => boolean;
}) {
  /** Nothing for the whole text. */
  const end = signal<number | undefined>(untracked(() => props.live() ? props.fresh && !reduceMotion() ? 0 : props.text().length : undefined));
  let known = props.fresh ? "" : untracked(props.text);
  /** What comes next catches up: with what was written before this was shown, or while the page was hidden or the stream lost. */
  let behind = !props.fresh && untracked(props.live);
  let over = false;
  let wasLive = untracked(props.live);
  /** Whether what came last came word by word. What is there at once does not come in softly either. */
  const soft = signal(props.fresh && wasLive);
  let pace = createPace(untracked(end) ?? 0);
  const steps = onBeats((now) => {
    const at = pace.move(now);
    const done = pace.done();
    end.set(done && !untracked(props.live) ? undefined : cutBefore(known, at, untracked(end) ?? 0));
    return !done;
  });
  effect(() => {
    const text = props.text();
    const live = props.live();
    // It goes on: what was there stays.
    if (live && !wasLive) {
      end.set(known.length);
      pace = createPace(known.length);
    }
    wasLive = live;
    const away = props.lost() || lifecycle() === "background";
    const more = live || (untracked(end) !== undefined && props.complete?.());
    const flows = more && !behind && !away && text.startsWith(known) && !reduceMotion();
    if (away) behind = true;
    else if (text !== known) behind = false;
    if (flows) { if (text !== known) soft.set(true); }
    // At its own end all came word by word, and the last words are still coming in.
    else if (live || untracked(end) !== undefined) soft.set(false);
    if (!flows) {
      steps.stop();
      end.set(live ? text.length : undefined);
      pace = createPace(text.length);
    } else {
      const now = performance.now();
      if (text.length > known.length) pace.arrive(text.length, now);
      // Once: what the reply still hears of after its last word would start it anew.
      if (!live && !over) pace.finish();
    }
    known = text;
    over = !live;
    if (flows) steps.start();
  });
  cleanup(steps.stop);
  return {
    // Remembered, so that what arrives changes nothing on the page before it shows.
    text: computed(() => { const at = end(); return at === undefined ? props.text() : props.text().slice(0, at); }),
    soft: () => soft(),
    /** Whether there is more to come or to show. */
    flowing: () => end() !== undefined,
  };
}
