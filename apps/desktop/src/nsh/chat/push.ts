// Lets the service tell this device of a reply while nobody looks at Phala. The service gets an
// address of the device's push service and sends it an empty message: the sentence comes from here.
//
// An address belongs to one account on this device, whose user asked for it by a press. Whatever ends
// that ends the address in the browser first, which needs neither the service nor a sign-in.
import { effect, signal, Storage, untracked } from "nsh";
import { uuidv7 } from "./engine/ids";
import type { ChatTransport, Features } from "./engine/types";
import { t } from "./i18n";

/** The push service of a platform. It does one thing at a time, in all tabs together. */
export interface PushDevice {
  /** A new address in place of any other, for whoever has this key. `words` is what the device then shows. */
  start: (key: string, words: string) => Promise<string>;
  /** The address, if there is still one for this key. */
  current: (key: string, words: string) => Promise<string | undefined>;
  /** From now on nothing reaches this device. */
  end: () => Promise<void>;
}

/** Written before there is an address, and there until it is certain that there is none. */
interface Note {
  /** Names this device to the service, anew for each address. */
  id: string;
  account: string;
  vault: string;
}
const NOTE = "chat.push";
async function noted(): Promise<Note | undefined> {
  const note = await Storage.getItem(NOTE);
  return note === null ? undefined : JSON.parse(note) as Note;
}

/** Ends the address of this device, whoever's it is. */
export async function endPush(device: PushDevice | undefined) {
  if (!device || !await noted()) return;
  await device.end();
  await Storage.removeItem(NOTE);
}

/** Ends it unless it is this account's. */
export async function keepPushFor(device: PushDevice | undefined, account: string | undefined) {
  if (device && (await noted())?.account !== account) await endPush(device);
}

interface PushOptions {
  device: PushDevice | undefined;
  account: string;
  vault: string;
  transport: Pick<ChatTransport, "keepPush" | "forgetPush">;
  /** What the service offers, once it has said so. */
  features: () => Features | undefined;
  /** The user wants notices, and the system allows them. Undefined until that is known. */
  on: () => boolean | undefined;
}

export type Push = ReturnType<typeof createPush>;

export function createPush({ device, account, vault, transport, features, on }: PushOptions) {
  /** `on`: the service has the address. `off`: there is none. */
  const state = signal<"unsure" | "off" | "on">(device ? "unsure" : "off");
  const key = () => features()?.push?.web?.key;
  /** One after another, so that the last choice of the user holds. */
  let work = Promise.resolve();
  const next = (task: () => Promise<void>) => work = work.then(task).catch(console.error);

  const leave = async () => {
    const note = await noted();
    await endPush(device);
    state.set("off");
    // An address that is no more tells nobody, and the service forgets it then. So this may fail.
    if (note?.vault === vault) await transport.forgetPush(note.id).catch(() => {});
  };
  const say = async ({ id }: Note, address: string) => {
    await transport.keepPush(id, address);
    // Another tab may have ended it meanwhile, with the account or without.
    if ((await noted())?.id === id) return state.set("on");
    await transport.forgetPush(id).catch(() => {});
    state.set("off");
  };

  effect(() => {
    const [wanted, offered, words] = [on(), key(), t("notice.ready")];
    const known = features();
    if (!device || wanted === undefined) return;
    untracked(() => void next(async () => {
      const note = await noted();
      if (!note) return state.set("off");
      if (note.account !== account || note.vault !== vault || !wanted) return leave();
      if (!known) return;
      // At every start: the service forgets a device that it has not heard of for long, and the browser may have a new address.
      const address = offered && await device.current(offered, words);
      // Without an answer it stays unsure: the service most likely has it from before.
      return address ? say(note, address) : leave();
    }));
  });

  return {
    offered: () => Boolean(device && key()),
    /** Whether the service has the address. */
    active: () => state() === "on",
    /** Whether the service may tell this device, so that nothing here does too. Of all tabs, as it asks the device. */
    mayTell: async () => Boolean(device && await noted().catch(() => undefined)),
    /** When the user presses: nothing else makes an address. */
    start: () => next(async () => {
      const offered = key();
      if (!device || !offered) return;
      await leave();
      const note = { id: uuidv7(Date.now()), account, vault };
      await Storage.setItem(NOTE, JSON.stringify(note));
      state.set("unsure");
      try {
        await say(note, await device.start(offered, t("notice.ready")));
      } catch (error) {
        // Nobody knows whether the service has it. Then there is none.
        await leave();
        throw error;
      }
    }),
    /** When the user signs out. */
    leave: () => next(leave),
  };
}
