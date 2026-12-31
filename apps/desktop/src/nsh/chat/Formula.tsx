// A formula in a reply. NSH draws it, and says nothing of it to a screen reader.
import { effect, signal, View } from "nsh";
import { TextView, type TextViewMath } from "nsh/base";
import { part } from "./part";

const wordsOf = signal<((tex: string) => string) | undefined>(undefined);
const words = part(() => import("./formula-words"));

export function Formula(props: { formula: TextViewMath; /** Put it into words for a screen reader, which else gets the TeX. */ inWords: boolean; /** Of the text around it: NSH gives it none, and TeX that cannot be drawn would not wrap. */ width: number }) {
  const { tex, display } = props.formula;
  effect(() => { if (props.inWords) words().then((module) => wordsOf.set(module.wordsOf), () => {}); });
  return (
    // The picture has nothing to say within it: Orca goes into one that does, and skips its name.
    <View style={{ maxWidth: props.width }} role="image" accessibilityLabel={(props.inWords && wordsOf()?.(tex)) || tex} copyText={display ? undefined : `$${tex}$`}>
      <TextView accessibilityElementsHidden document={{ blocks: [display ? { type: "math", tex } : { type: "paragraph", content: [{ type: "math", tex }] }] }}
        class="text-(length:--text-reading) leading-[var(--leading-reading)] text-foreground" />
    </View>
  );
}
