// The browser's push service, which reaches this device while Phala is closed.
import { host } from "nsh";
import type { PushDevice } from "./push";

/** An iPhone has one only for a page on its home screen. */
export const webPush = async (): Promise<PushDevice | undefined> => await host.call("push.offered") ? {
  start: (key, words) => host.call<string>("push.start", { key, words }, { timeout: 30_000 }),
  current: async (key, words) => await host.call<string | null>("push.current", { key, words }) ?? undefined,
  end: () => host.call<void>("push.end"),
} : undefined;
