// A formula in a reply. NSH draws it, and says nothing of it to a screen reader.
import { effect, platform, signal, View } from "nsh";
import { TextView, type TextViewMath } from "nsh/base";
import { part } from "./part";

const wordsOf = signal<((tex: string) => string) | undefined>(undefined);
const words = part(() => import("./formula-words"));

/**
 * In a browser NSH loads what draws formulas with the first one, and shows TeX until then. It does not say when
 * that is there, so a formula that is far narrower than its TeX tells it. What cannot load in this time shows as TeX.
 */
const drawn = signal(platform.os !== "web");
const PROBE = "\\phantom{x}";
const PATIENCE = 8000;
let waiting = false;

/** About the size of a formula, for the time before it is drawn. */
function roomFor(tex: string) {
  const signs = tex.replace(/\\(?:left|right|text\w*|math\w+|,|;|!)/g, "").replace(/\\[a-z]+/gi, "x").replace(/[{}^_\s]/g, "").length;
  const rows = tex.split("\\\\").length;
  return { width: signs * 9, height: rows * (/\\(?:d?frac|sum|int|prod|begin)/.test(tex) ? 56 : 28) };
}

export function Formula(props: { formula: TextViewMath; /** Put it into words for a screen reader, which else gets the TeX. */ inWords: boolean; /** Of the text around it: NSH gives it none, and TeX that cannot be drawn would not wrap. */ width: number | "100%" }) {
  const { tex, display } = props.formula;
  effect(() => { if (props.inWords) words().then((module) => wordsOf.set(module.wordsOf), () => {}); });
  if (!drawn() && !waiting) {
    waiting = true;
    setTimeout(() => drawn.set(true), PATIENCE);
  }
  const room = () => {
    if (drawn()) return { maxWidth: props.width };
    const { width, height } = roomFor(tex);
    return display ? { maxWidth: props.width, height, overflow: "hidden" as const, opacity: 0 } : { maxWidth: typeof props.width === "number" ? Math.min(props.width, width) : width, height: 24, overflow: "hidden" as const, opacity: 0 };
  };
  return (
    // The picture has nothing to say within it: Orca goes into one that does, and skips its name.
    <View style={room()} role="image" accessibilityLabel={(props.inWords && wordsOf()?.(tex)) || tex} copyText={display ? undefined : `$${tex}$`}>
      <TextView accessibilityElementsHidden document={{ blocks: [display ? { type: "math", tex } : { type: "paragraph", content: [{ type: "math", tex }] }] }}
        class="text-(length:--text-reading) leading-[var(--leading-reading)] text-foreground" />
      <If when={!drawn()}>
        <View class="absolute left-0 top-0 items-start" accessibilityElementsHidden onLayout={({ bounds }) => { if (bounds.size.width > 0 && bounds.size.width < 40) drawn.set(true); }}>
          <TextView document={{ blocks: [{ type: "paragraph", content: [{ type: "math", tex: PROBE }] }] }} />
        </View>
      </If>
    </View>
  );
}
