import { fontScale, keyboardFrame, safeArea, windowSize } from "nsh";

/** What a sheet needs to keep its head and foot in view and still show enough between them, at the usual text size. */
const ENOUGH = 480;

/** The height that is really left: a keyboard takes some, and the zoom of a browser makes the window smaller. */
export const heightLeft = () => windowSize().height - safeArea().top - Math.max(safeArea().bottom, keyboardFrame().height);

/** Whether a place this high is too low to keep anything but the most needed in view. Larger text needs more. The one rule for all sheets, lists and the sidebar. */
export const isLow = (height = heightLeft()) => height < ENOUGH * fontScale();

/** Whether a head, a foot and a field between them no longer fit, as on a phone on its side with the keyboard up. There has to be the width for the buttons of the foot beside the title. */
export const isCramped = () => isLow(heightLeft() * 2) && windowSize().width >= 480;
