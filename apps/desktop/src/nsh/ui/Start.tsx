// What moves on the start page: the mark, and whatever comes in after it.
import { createMotion, untracked, View, type JSX } from "nsh";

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
