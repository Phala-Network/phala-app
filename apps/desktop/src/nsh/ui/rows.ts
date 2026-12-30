// Keeps the keyboard's place in a list whose rows go, or move, by what is done with them.
import { cleanup, type ViewRef } from "nsh";

/** `ids` are the rows in the order they show. */
export function createRows(ids: () => readonly string[]) {
  /** A long list uses a row again for another id, and keeps some hidden, which take no focus. */
  const rows = new Map<ViewRef, () => string>();
  return {
    ref: (id: () => string) => (row: ViewRef) => {
      rows.set(row, id);
      cleanup(() => rows.delete(row));
    },
    /** Call it before the change. The focus is then on that row, or on the one that took its place. */
    hold(id: string) {
      const before = ids();
      const at = before.indexOf(id);
      // Two frames later the rows are there, and a menu has given the focus back.
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const now = new Set(ids());
        const next = [...before.slice(at), ...before.slice(0, at).reverse()].find((each) => now.has(each));
        for (const [row, shown] of rows) if (shown() === next) row.focus();
      }));
    },
  };
}
