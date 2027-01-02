// A button that acts, or moves the focus, once its key is let go: a key held on it goes on being pressed, and would press what has the focus next.
import { View, type JSX } from "nsh";
import { Button } from "./Button";

const presses = (key: string) => key === "Enter" || key === " ";

/** The rule by itself. However long the key is held, it acts once, and never for a key that went down elsewhere. */
export function afterRelease() {
  let held: "here" | "elsewhere" | undefined;
  let waits: (() => void) | undefined;
  const release = () => {
    held = undefined;
    const act = waits;
    waits = undefined;
    act?.();
  };
  return {
    down: (key: string, repeat = false) => { if (presses(key)) held ??= repeat ? "elsewhere" : "here"; },
    up: (key: string) => { if (presses(key)) release(); },
    release,
    give: (act: () => void) => { if (!held) act(); else if (held === "here") waits = act; },
  };
}

export function ReleaseButton(props: Parameters<typeof Button>[0]): JSX.Element {
  const key = afterRelease();
  return (
    <View class={`min-w-0 max-w-full shrink-0 ${props.wide ? "w-full" : ""}`} onKeyDown={({ key: name, repeat }) => key.down(name, repeat)} onKeyUp={({ key: name }) => key.up(name)} onFocusOut={key.release}>
      <Button {...props} onPress={() => key.give(props.onPress)} />
    </View>
  );
}
