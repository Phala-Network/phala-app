// The Mac's own menu at a button, as its apps have it. NSH gives Windows and Linux an older look for these, so there the shared one shows.
import { platform, signal, type ViewRef } from "nsh";
import { isAvailable, Menu, type MenuItem } from "nsh/desktop";

export const hasSystemMenu = isAvailable && platform.os === "macos";

/** Of one button. `items` are read when it opens. */
export function createSystemMenu(items: () => MenuItem[]) {
  let button: ViewRef | undefined;
  const open = signal(false);
  return {
    open: () => open(),
    ref: (node: ViewRef) => { button = node; },
    async show() {
      if (open()) return;
      open.set(true);
      try {
        const place = await button?.measure();
        await Menu.popup(items(), place ? { x: place.pagePosition.x, y: place.pagePosition.y + place.bounds.size.height + 4 } : undefined);
      } finally {
        open.set(false);
      }
    },
  };
}
