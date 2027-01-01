import { cleanup, effect, signal, untracked } from "nsh";

const layers = signal(0);
const menus = signal(0);
/** Whether a dialog, a menu or a popover is over the page. A key that the page binds everywhere would come before their Escape. */
export const isCovered = () => layers() > 0;
/** Whether a menu or a side menu is there, or still slides out. */
export const hasMenu = () => menus() > 0;

/** Goes inside each of them. */
export function Layer(props: { menu?: boolean }) {
  const counts = props.menu ? [layers, menus] : [layers];
  effect(() => untracked(() => { for (const count of counts) count.update((now) => now + 1); }));
  cleanup(() => { for (const count of counts) count.update((now) => now - 1); });
  return <></>;
}
