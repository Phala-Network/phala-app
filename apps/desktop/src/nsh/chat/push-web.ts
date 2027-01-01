// The browser's push service, which reaches this device while Phala is closed.
import { host } from "nsh";
import type { PushDevice } from "./push";

/** An iPhone has one only for a page on its home screen. */
export const webPush = async (): Promise<PushDevice | undefined> => await host.call("push.offered") ? {
  address: (key, words) => host.call<string>("push.address", { key, words }, { timeout: 0 }),
  end: () => host.call<void>("push.end"),
} : undefined;
