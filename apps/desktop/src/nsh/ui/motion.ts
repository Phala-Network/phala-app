// How what opens over a page comes in. One rule for the whole app, and nothing flies across the window:
// - a message that was just sent rises a little to its place;
// - a dialog fades in where it stands (Dialog.tsx), a popup fades in beside what opened it;
// - both go at once, as they do what the user just asked for;
// - the sheets and side menus of a phone keep the motion of NSH and of the system.
// Who asked the system for less motion gets none: NSH leaves it out.
import { LayoutAnimation, type MotionSpec } from "nsh";

/** A dialog and the shade behind it. */
export const DIALOG: MotionSpec = { keyframes: { opacity: [0, 1], scale: [0.97, 1], translateY: [8, 0] }, duration: 260, easing: [0.22, 1, 0.36, 1] };

/** The ground of what stands over the page: no line of its own, but a shadow with an edge. */
export const FLOATING = "bg-popover shadow-[0_0_0_0.5px_rgba(0,0,0,0.12),0_12px_40px_rgba(0,0,0,0.14)]";

/** The ground of a panel over the whole page. Its line is for dark, where a shadow is not seen. */
export const PANEL = "bg-dialog shadow-[0_24px_80px_rgba(0,0,0,0.22)] dark:border dark:border-border";

/** The classes of a menu, a list or a popover: its look, and how it comes in. */
export const popup = (look: string) => ({ popupClass: `${look} transition-opacity duration-100 ease-out`, popupStartingClass: "opacity-0" });

/** A message that was just sent: up from the message box. */
export const SENT: MotionSpec = { keyframes: { opacity: [0, 1], translateY: [18, 0] }, duration: 340, easing: [0.22, 1, 0.36, 1] };

/** What takes the place of something else, such as the controls of a message box. */
export const SWAP: MotionSpec = { keyframes: { opacity: [0, 1] }, duration: 120, easing: "easeOut" };

/** How long what stands beside the page takes to slide in or out. */
export const SLIDE = 260;
/** Call it right before the change that moves it, so that it and the page beside it slide to their new places. */
export const slideNext = () => LayoutAnimation.configureNext({ duration: SLIDE, update: { type: "easeOut" } });
