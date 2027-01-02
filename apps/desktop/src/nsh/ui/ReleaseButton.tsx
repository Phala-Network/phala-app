// A button that acts, or moves the focus, once its key is let go: a key held on it goes on being pressed, and would press what has the focus next.
import { effect, lifecycle, View, type JSX } from "nsh";
import { Button } from "./Button";

const presses = (key: string) => key === "Enter" || key === " ";

/** The rule by itself. However long the key is held, it acts once, when that key is let go, and never for a key that went down elsewhere. Who leaves before that has changed their mind. */
export function afterRelease() {
  let held: { key: string; isHere: boolean } | undefined;
  let waits: (() => void) | undefined;
  const cancel = () => { held = undefined; waits = undefined; };
  return {
    down: (key: string, repeat = false) => { if (presses(key)) held ??= { key, isHere: !repeat }; },
    up: (key: string) => {
      if (key !== held?.key) return;
      const act = waits;
      cancel();
      act?.();
    },
    cancel,
    give: (act: () => void) => { if (!held) act(); else if (held.isHere) waits = act; },
  };
}

export function ReleaseButton(props: Parameters<typeof Button>[0]): JSX.Element {
  const key = afterRelease();
  // Another window hears of the key that is let go there.
  effect(() => { if (lifecycle() !== "active") key.cancel(); });
  return (
    <View class={`min-w-0 max-w-full shrink-0 ${props.wide ? "w-full" : ""}`} onKeyDown={({ key: name, repeat }) => key.down(name, repeat)} onKeyUp={({ key: name }) => key.up(name)} onFocusOut={key.cancel}>
      <Button {...props} onPress={() => key.give(props.onPress)} />
    </View>
  );
}
