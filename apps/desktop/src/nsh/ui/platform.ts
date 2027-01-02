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

/** Phones and tablets are read at arm's length and pressed by a finger. Safari also zooms into a field with less than 16 px. The theme itself is for computers. */
const HANDHELD = {
  "text-xs": "12.5px", "text-xs--line-height": "18px", "text-sm": "14px", "text-sm--line-height": "20px", "text-base": "15px", "text-base--line-height": "22px",
  "text-xl": "20px", "text-xl--line-height": "28px", "text-2xl": "24px", "text-2xl--line-height": "32px",
  "text-reading": "16px", "leading-reading": "26px", "text-writing": "16px", "leading-writing": "24px", "height-bar": "56px", "height-row": "64px",
};

/** The sizes of the theme on this device. Material asks for 48 dp under a finger, Apple for the 44 pt of the theme. */
const SIZES = { ...theme.cssVars.theme, ...!platform.desktop && HANDHELD, ...platform.os === "android" && { touch: "48px", "touch-over": "12px" } };

/** One of them in points, for what is calculated. */
export const sizeOf = (name: keyof typeof HANDHELD | "touch" | "height-composer") => parseFloat(SIZES[name]);

/** Of an icon beside text. */
export const ICON = platform.desktop ? 16 : 18;

/** Call it before the first page shows. */
export function applyPlatform() {
  if (!platform.desktop) setTheme({ cssVars: { ...theme.cssVars, theme: SIZES } });
}
