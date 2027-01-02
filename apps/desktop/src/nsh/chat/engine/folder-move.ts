import type { Document } from "./folder-create";

export interface Move { from: string; to: string }

export function createMover(enabled: () => boolean) {
  function proposal({ folder, moves }: Record<string, unknown>): Document | undefined {
    if (typeof folder !== "number" || !Number.isSafeInteger(folder) || folder < 0 ||
      !Array.isArray(moves) || !moves.length || moves.length > 32) return;
    const plan: Move[] = [];
    for (const pair of moves) {
      if (!pair || typeof pair.from !== "string" || typeof pair.to !== "string") return;
      plan.push({ from: pair.from, to: pair.to });
    }
    return { folder, path: "", moves: plan };
  }
  return { enabled, proposal };
}
export type Mover = ReturnType<typeof createMover>;
