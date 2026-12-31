import { cleanup, createMotion, type JSX } from "nsh";
import { Dialog as BaseDialog, type DialogProps } from "nsh/base";
import { Layer } from "./Layer";
import { DIALOG } from "./motion";

/** Whether one has just gone. */
let left = false;

/** A dialog over the window, with a shade behind it. NSH's own motions for it take longer, and one crosses the window. */
export function Dialog(props: Omit<DialogProps, "animation" | "style" | "backdropClass" | "backdropStyle">): JSX.Element {
  // One that takes the place of another is there at once: else the page behind would light up in between.
  const motion = createMotion(left ? {} : { enter: DIALOG });
  cleanup(() => { left = true; setTimeout(() => { left = false; }); });
  // `grow` fills no room. Without it NSH 0.12 forgets how high the window is, and a height in percent counts for nothing.
  return <BaseDialog {...props} animation="none" style={motion.style} backdropClass="grow bg-neutral-950/40" backdropStyle={{ opacity: motion.opacity }}><Layer />{props.children}</BaseDialog>;
}
