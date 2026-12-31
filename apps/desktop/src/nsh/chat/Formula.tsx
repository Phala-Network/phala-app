// A formula in a reply. NSH draws it, and says nothing of it to a screen reader.
import { effect, signal, View } from "nsh";
import { TextView, type TextViewMath } from "nsh/base";

const wordsOf = signal<((tex: string) => string) | undefined>(undefined);
let asked = false;
function load() {
  if (asked) return;
  asked = true;
  import("./formula-words").then((module) => wordsOf.set(module.wordsOf), () => {});
}

export function Formula(props: { formula: TextViewMath; /** Put it into words for a screen reader, which else gets the TeX. */ inWords: boolean; /** Of the text around it: NSH gives it none, and TeX that cannot be drawn would not wrap. */ width: number }) {
  const { tex, display } = props.formula;
  effect(() => { if (props.inWords) load(); });
  return (
    <View style={{ maxWidth: props.width }} role="image" accessibilityLabel={(props.inWords && wordsOf()?.(tex)) || tex} copyText={display ? undefined : `$${tex}$`}>
      <TextView document={{ blocks: [display ? { type: "math", tex } : { type: "paragraph", content: [{ type: "math", tex }] }] }}
        class="text-(length:--text-reading) leading-[var(--leading-reading)] text-foreground" />
    </View>
  );
}
