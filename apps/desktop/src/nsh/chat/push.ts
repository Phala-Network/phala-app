// Lets the service tell this device of a reply while Phala is open nowhere. The service gets an
// address of the device's push service and sends it an empty message: the sentence comes from here.
import { effect, signal, Storage, untracked } from "nsh";
import { uuidv7 } from "./engine/ids";
import type { ChatTransport, Features } from "./engine/types";
import { t } from "./i18n";

/** The push service of a platform. */
export interface PushDevice {
  /** Where it reaches this device, for whoever has this key. `words` is what the device then shows. Again changes only what is new. */
  address: (key: string, words: string) => Promise<string>;
  /** From now on nothing reaches this device. */
  end: () => Promise<void>;
}

/** Names this device to the service, among those of the vault. */
const DEVICE = "chat.push";

interface PushOptions {
  device: PushDevice | undefined;
  transport: Pick<ChatTransport, "keepPush" | "forgetPush">;
  /** What the service offers, once it is known and can be asked. */
  offered: () => Features["push"];
  /** The user wants notices, and the system allows them. */
  on: () => boolean;
}

export type Push = ReturnType<typeof createPush>;

export function createPush({ device, transport, offered, on }: PushOptions) {
  /** The service has the address, so it tells of a reply and a hidden page need not. */
  const active = signal(false);
  /** One after another, so that the last choice of the user holds. */
  let work = Promise.resolve();
  const next = (task: () => Promise<void>) => { work = work.then(task).catch(() => active.set(false)); };

  const leave = async () => {
    active.set(false);
    const id = await Storage.getItem(DEVICE);
    if (!device || !id) return;
    // Both, whichever fails: an address that is no more tells nobody, and the service forgets it then.
    const done = await Promise.allSettled([device.end(), transport.forgetPush(id)]);
    if (done.every(({ status }) => status === "fulfilled")) await Storage.removeItem(DEVICE);
  };

  effect(() => {
    const key = offered()?.web?.key;
    const wanted = on();
    const words = t("notice.ready");
    if (!device || !offered()) return;
    untracked(() => next(async () => {
      if (!key || !wanted) return leave();
      // At every start: the service forgets a device that it has not heard of for long, and the browser may have a new address.
      const address = await device.address(key, words);
      const id = await Storage.getItem(DEVICE) ?? uuidv7(Date.now());
      await Storage.setItem(DEVICE, id);
      await transport.keepPush(id, address);
      active.set(true);
    }));
  });

  return {
    /** Whether a reply is told of with Phala closed. */
    offered: () => Boolean(device && offered()?.web),
    active: () => active(),
    /** When the user signs out. */
    leave: () => next(leave),
  };
}
