import { cleanup, effect, signal, untracked } from "nsh";

const steps = signal(0);
/**
 * Whether a menu or a side menu is there, or still slides out. It has a step in the
 * browser's history until it is gone, and an address set before that goes with it.
 */
export const hasHistoryStep = () => steps() > 0;

/** Goes inside what `hasHistoryStep` is about. */
export function HistoryStep() {
  effect(() => untracked(() => steps.update((count) => count + 1)));
  cleanup(() => steps.update((count) => count - 1));
  return <></>;
}
