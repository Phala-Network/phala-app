// How loud a recording is. The bars move at the pace of the clock, not of the levels:
// one long transition of the platform moves them all, so that no frame costs a script.
import { Canvas, type CanvasRenderingContext2D, type CanvasSize, computed, lifecycle, reduceMotion, signal, token, untracked, View } from "nsh";
import { LEVEL_TIME } from "./dictation";

const BAR = 2;
/** From one bar to the next. */
const STEP = 5;
/** So many bars are drawn together. */
const PIECE = 10;
/** Long enough for any recording, in levels. */
const FAR = 10_000;

/** A quiet room is flat. */
const loud = (level = 0) => Math.min(1, Math.max(0, (level - 0.35) / 0.45));

export function Wave(props: { /** By the clock of `Date.now`. */ began: number; /** One for each `LEVEL_TIME` since then. */ levels: readonly number[] }) {
  return (
    <View accessibilityElementsHidden class="h-full w-full justify-center overflow-hidden">
      <If when={lifecycle() !== "background"}>
        <If when={!reduceMotion()} else={
          <View class="h-0.5 rounded-full bg-foreground/10"><View class="h-full rounded-full bg-foreground" style={{ width: `${loud(Math.max(...props.levels.slice(-3))) * 100}%` }} /></View>
        }>
          <Bars began={props.began} levels={props.levels} />
        </If>
      </If>
    </View>
  );
}

function Bars(props: { began: number; levels: readonly number[] }) {
  const width = signal(0);
  const start = untracked(() => (Date.now() - props.began) / LEVEL_TIME);
  const moving = signal(false);
  // It moves away from where it was drawn once.
  requestAnimationFrame(() => requestAnimationFrame(() => moving.set(true)));
  const count = computed(() => props.levels.length);
  /** Only the newest piece is drawn again when a level comes. */
  const pieces = computed(() => {
    if (!width()) return [];
    const first = Math.floor((count() - width() / STEP) / PIECE) - 1;
    return Array.from({ length: Math.floor(count() / PIECE) + 2 - first }, (_, index) => first + index);
  });
  const draw = (piece: number) => {
    const known = computed(() => Math.min(count(), (piece + 1) * PIECE));
    return (cx: CanvasRenderingContext2D, { height }: CanvasSize) => {
      known();
      const levels = untracked(() => props.levels);
      cx.lineWidth = BAR;
      cx.lineCap = "round";
      cx.strokeStyle = token("foreground");
      cx.beginPath();
      for (let index = 0; index < PIECE; index++) {
        const at = piece * PIECE + index;
        // Up at once, down softly.
        const half = Math.max(loud(levels[at]), loud(levels[at - 1]) * 0.6, loud(levels[at - 2]) * 0.3) * (height - BAR) / 2;
        const x = index * STEP + BAR;
        cx.moveTo(x, height / 2 - half);
        cx.lineTo(x, height / 2 + half + 0.01);
      }
      cx.stroke();
    };
  };
  return (
    <View class="absolute inset-0" style={{ maskImage: "linear-gradient(to right, transparent, black 10%, black 90%, transparent)" }} onLayout={({ bounds }) => width.set(bounds.size.width)}>
      {/* A level is known when its bar comes to the edge. */}
      <View class="absolute inset-y-0 left-full w-0" style={{ translate: -(moving() ? FAR : start) * STEP, transitionProperty: "transform", transitionDuration: (FAR - start) * LEVEL_TIME, transitionTimingFunction: "linear" }}>
        <Each of={pieces()} key={(piece) => piece}>
          {(piece) => <Canvas class="absolute inset-y-0" style={{ left: (piece() * PIECE + 2) * STEP, width: PIECE * STEP }} draw={draw(piece())} />}
        </Each>
      </View>
    </View>
  );
}
