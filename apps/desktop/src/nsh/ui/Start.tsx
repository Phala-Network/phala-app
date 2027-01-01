// What the brand's mark does: on the start page it writes itself, while the app works a light goes through it. And what comes in after it.
import { cleanup, computed, createMotion, effect, reduceMotion, untracked, View, type JSX } from "nsh";
import { SWAP } from "./motion";

/** Comes in softly, a little after what stands above it. Who asks for less motion sees it at once. */
export function Rise(props: { step: number; class?: string; children?: JSX.Element }) {
  const motion = createMotion({ enter: { keyframes: { opacity: [0, 1], translateY: [8, 0] } }, duration: 420, delay: untracked(() => props.step) * 80, easing: "easeOut" });
  return <View class={props.class} style={motion.style}>{props.children}</View>;
}

/** The strokes of the brand's mark on a grid of 48, in the order they are written. */
const STROKES = [[11, 10.7, 21.6, 5.4], [32.5, 16, 5.4, 8], [16.5, 24, 16, 5.4], [11, 16, 5.6, 8], [11, 29.3, 5.4, 8]] as const;

/** The mark of the brand. It writes itself once. */
export function StartMark(props: { size: number }) {
  const at = (value: number) => value * props.size / 48;
  return (
    <View accessibilityElementsHidden class="shrink-0 overflow-hidden bg-[#CDFA50]" style={{ width: props.size, height: props.size, borderRadius: props.size / 8 }}>
      {STROKES.map(([x, y, width, height], index) => {
        const motion = createMotion({ enter: { keyframes: { opacity: [0, 1] } }, duration: 120, delay: 200 + index * 90 });
        return <View class="absolute bg-[#1E2119]" style={{ left: at(x), top: at(y), width: at(width), height: at(height), opacity: motion.opacity }} />;
      })}
    </View>
  );
}

/** Where the strokes begin on that grid, and how much of it they take. */
const [LEFT, TOP, SPAN] = [11, 10.7, 27] as const;
/** The mark has four pieces: its first and fourth stroke are one. */
const PIECE = [0, 1, 2, 0, 3] as const;
const DIM = 0.28;

/** How long a mark that takes the place of another may take to come, so that the light goes on in it. */
const HANDOVER = 1000;

/**
 * One light for all marks that show at a time. It goes on while one takes the place of another, and
 * nothing that arrives in the meantime starts it again. Only it moves, natively and at a low rate, as this can take minutes.
 */
const light = (() => {
  const pieces = [0, 1, 2, 3].map(() => createMotion({ initial: { opacity: DIM } }));
  let marks = 0;
  let plays = false;
  const rest = () => {
    if (marks) return;
    plays = false;
    for (const { opacity } of pieces) opacity.set(DIM);
  };
  return {
    pieces,
    /** Keeps it going until the returned function is called. */
    keep() {
      marks++;
      if (!plays) pieces.forEach((piece, index) => {
        const from = index / 9;
        void piece.play({
          keyframes: { opacity: [DIM, { offset: from, value: DIM }, { offset: from + 0.14, value: 1 }, { offset: from + 0.3, value: 1 }, { offset: from + 0.55, value: DIM }, DIM] },
          duration: 1800, easing: "easeInOut", iterations: "infinite", frameRate: 24,
        });
      });
      plays = true;
      return () => { marks--; setTimeout(rest, HANDOVER); };
    },
  };
})();

/**
 * The mark where an icon stands: while `working` a light goes through its pieces in the
 * order they are written, and rests before it starts again. After that it is an icon like the others.
 */
export function WorkingMark(props: { working: boolean; size?: number }) {
  const size = () => props.size ?? 14;
  const at = (value: number) => value * size() / SPAN;
  /** Stays the same while what is worked on changes. */
  const lit = computed(() => props.working && !reduceMotion());
  effect(() => { if (lit()) cleanup(light.keep()); });
  return (
    <View accessibilityElementsHidden class="shrink-0" style={{ width: size(), height: size() }}>
      {STROKES.map(([x, y, width, height], index) =>
        <View class={`absolute ${props.working ? "bg-signal" : "bg-muted-foreground"}`} style={{ left: at(x - LEFT), top: at(y - TOP), width: at(width), height: at(height), opacity: lit() ? light.pieces[PIECE[index]!]!.opacity : 1 }} />)}
    </View>
  );
}

/** What opens below a line or joins the page, in the place it then has. `still` for one that was there before. */
export function Unfold(props: { class?: string; still?: boolean; children?: JSX.Element }) {
  const motion = createMotion(untracked(() => props.still) ? {} : { enter: SWAP });
  return <View class={props.class} style={motion.style}>{props.children}</View>;
}
