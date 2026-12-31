// On a Mac the settings of the app with Chat are a window of their own.
import { signal } from "nsh";
import { currentWindow, isAvailable, Window } from "nsh/desktop";
import { mainWindow } from "./main-window";

export const SETTINGS_WINDOW = "settings";
/** The windows that show panels and notices. */
export type Place = "main" | "settings";

/** Of the component that is made now. */
export const placeHere = (): Place => isAvailable && currentWindow().id === SETTINGS_WINDOW ? "settings" : "main";

/** The window the user works in, or did last: a question of the system has the focus for itself. */
export const placeInUse = signal<Place>("main");

export function bringForward(place: Place) {
  const win = Window.get(place === "main" ? "main" : SETTINGS_WINDOW);
  if (win) return mainWindow.focus(win);
}
