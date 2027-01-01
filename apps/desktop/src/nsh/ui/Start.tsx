// What the brand's mark does: on the start page it writes itself, while the app works a light goes through it. And what comes in after it.
import { createMotion, effect, reduceMotion, untracked, View, type JSX } from "nsh";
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

/**
 * The mark where an icon stands: while `working` a light goes through its pieces in the
 * order they are written, and rests before it starts again. After that it is an icon like the others.
 * Only the light moves, natively and at a low rate, as this can take minutes.
 */
export function WorkingMark(props: { working: boolean; size?: number }) {
  const size = () => props.size ?? 14;
  const at = (value: number) => value * size() / SPAN;
  return (
    <View accessibilityElementsHidden class="shrink-0" style={{ width: size(), height: size() }}>
      {STROKES.map(([x, y, width, height], index) => {
        const motion = createMotion();
        effect(() => {
          if (!props.working || reduceMotion()) return motion.reset();
          const from = PIECE[index]! / 9;
          void motion.play({
            keyframes: { opacity: [DIM, { offset: from, value: DIM }, { offset: from + 0.14, value: 1 }, { offset: from + 0.3, value: 1 }, { offset: from + 0.55, value: DIM }, DIM] },
            duration: 1800, easing: "easeInOut", iterations: "infinite", frameRate: 24,
          });
        });
        return <View class={`absolute ${props.working ? "bg-signal" : "bg-muted-foreground"}`} style={{ left: at(x - LEFT), top: at(y - TOP), width: at(width), height: at(height), opacity: motion.opacity }} />;
      })}
    </View>
  );
}

/** What opens below a line or joins the page, in the place it then has. `still` for one that was there before. */
export function Unfold(props: { class?: string; still?: boolean; children?: JSX.Element }) {
  const motion = createMotion(untracked(() => props.still) ? {} : { enter: SWAP });
  return <View class={props.class} style={motion.style}>{props.children}</View>;
}
