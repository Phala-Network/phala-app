// What differs between the platforms: the values here, and the parts of
// `Actions.tsx` (menus), `alert.ts` (questions) and `Sheet.tsx`. Pages are the
// same everywhere.
import { platform, setTheme, signal } from "nsh";
import theme from "../theme.json";

/** iPhone, iPad and Android, which bring their own headers, menus and sheets. A browser on a phone does not. */
export const isMobileApp = platform.os === "ios" || platform.os === "android";

/** A device held in one hand, whichever way it is turned. Browsers count too. */
export const isPhone = platform.idiom === "phone";

/** Whether the window shows the system's material (macOS, Windows 11), so that lists beside a page leave their background out. */
export const windowMaterial = signal(false);

/** Call it before the first page shows. Material asks for 48 dp under a finger, Apple for the 44 pt of the theme. */
export function applyPlatform() {
  if (platform.os !== "android") return;
  setTheme({ cssVars: { ...theme.cssVars, theme: { ...theme.cssVars.theme, touch: "48px", "touch-over": "12px" } } });
}
