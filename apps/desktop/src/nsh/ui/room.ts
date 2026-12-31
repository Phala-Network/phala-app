import { fontScale, keyboardFrame, platform, safeArea, windowSize } from "nsh";

/** What a sheet needs to keep its head and foot in view and still show enough between them, at the usual text size. */
const ENOUGH = 480;

/** The head of a page and a field below it. */
const LEAST = 128;

/** The height that a keyboard takes from a page. A browser on a phone on its side may leave less than a head and a field need. The page keeps that much then, and a finger moves it, as the browser shows a part of it. */
export const keyboardRoom = () => platform.os === "web" ? Math.max(0, Math.min(keyboardFrame().height, windowSize().height - LEAST)) : keyboardFrame().height;

/** The height that is really left: a keyboard takes some, and the zoom of a browser makes the window smaller. */
export const heightLeft = () => windowSize().height - safeArea().top - Math.max(safeArea().bottom, keyboardRoom());

/** Whether a place this high is too low to keep anything but the most needed in view. Larger text needs more. The one rule for all sheets, lists and the sidebar. */
export const isLow = (height = heightLeft()) => height < ENOUGH * fontScale();

/** Whether a head, a foot and a field between them no longer fit, as on a phone on its side with the keyboard up. There has to be the width for the buttons of the foot beside the title. */
export const isCramped = () => isLow(heightLeft() * 2) && windowSize().width >= 480;
