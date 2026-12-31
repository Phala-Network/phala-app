import { fontScale, keyboardFrame, safeArea, windowSize } from "nsh";

/** What a sheet needs to keep its head and foot in view and still show enough between them, at the usual text size. */
const ENOUGH = 480;

/** The height that is really left: a keyboard takes some, and the zoom of a browser makes the window smaller. */
export const heightLeft = () => windowSize().height - safeArea().top - Math.max(safeArea().bottom, keyboardFrame().height);

/** Whether a place this high is too low to keep anything but the most needed in view. Larger text needs more. The one rule for all sheets, lists and the sidebar. */
export const isLow = (height = heightLeft()) => height < ENOUGH * fontScale();

/** Whether a head, a foot and a field between them no longer fit, as on a phone on its side with the keyboard up. There has to be the width for the buttons of the foot beside the title. */
export const isCramped = () => isLow(heightLeft() * 2) && windowSize().width >= 480;

/** The head of a page or a sheet, and a field below it. */
const LEAST = 112;

/** Whether not even a head and a field fit together: a browser on a phone on its side leaves some 70 below its own bar. The field has all of it then, and the head is above it in what scrolls. */
export const isTiny = () => heightLeft() < LEAST;
