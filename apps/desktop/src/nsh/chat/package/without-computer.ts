export const usesComputer = false;
export const createComputer: typeof import("../engine/computer").createComputer = () => ({
  computerNow: () => undefined,
  awaitComputer: () => undefined,
  prepareComputer: async () => undefined,
});
export const runFileSender: typeof import("../service/run-file").runFileSender = () => undefined;
