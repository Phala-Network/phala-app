// How what opens over a page comes in. One rule for the whole app, and nothing flies across the window:
// - a dialog fades in where it stands (Dialog.tsx), a popup fades in beside what opened it;
// - both go at once, as they do what the user just asked for;
// - the sheets and side menus of a phone keep the motion of NSH and of the system.
// Who asked the system for less motion gets none: NSH leaves it out.
import { LayoutAnimation, type MotionSpec } from "nsh";

/** A dialog and the shade behind it. */
export const DIALOG: MotionSpec = { keyframes: { opacity: [0, 1], scale: [0.98, 1] }, duration: 150, easing: "easeOut" };

/** The classes of a menu, a list or a popover: its look, and how it comes in. */
export const popup = (look: string) => ({ popupClass: `${look} transition-opacity duration-100 ease-out`, popupStartingClass: "opacity-0" });

/** What takes the place of something else, such as the controls of a message box. */
export const SWAP: MotionSpec = { keyframes: { opacity: [0, 1] }, duration: 120, easing: "easeOut" };

/** How long what stands beside the page takes to slide in or out. */
export const SLIDE = 150;
/** Call it right before the change that moves it, so that it and the page beside it slide to their new places. */
export const slideNext = () => LayoutAnimation.configureNext({ duration: SLIDE, update: { type: "easeOut" } });
