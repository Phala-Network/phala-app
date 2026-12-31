import { cleanup, effect, signal, untracked } from "nsh";
import { hasHistoryStep } from "./HistoryStep";

const layers = signal(0);
/** Whether a dialog, a menu or a popover is over the page. A key that the page binds everywhere would come before their Escape. */
export const isCovered = () => layers() > 0 || hasHistoryStep();

/** Goes inside each of them that has no `HistoryStep`. */
export function Layer() {
  effect(() => untracked(() => layers.update((count) => count + 1)));
  cleanup(() => layers.update((count) => count - 1));
  return <></>;
}
