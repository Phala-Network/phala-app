// What stands between the sign-in and the chats: a key that only the user's
// devices have. SPEC.md §2 "Vaults" in services/chat has the rules. The words
// "vault" and "account key" are for code only.
import { batch, cleanup, signal } from "nsh";
import type { ChatStorage, KeyValues } from "./engine/storage";
import { type ChannelCheckId, ChatError, type ChatTransport } from "./engine/types";
import type { Bytes } from "./service/bytes";
import { NotVerified, type ServicePlatform } from "./service/channel";
import { vaultChats } from "./service/chats";
import { type AccountKey, accessSecret, newAccountKey } from "./service/keys";
import { newRecoveryCode, openWithCode, readRecoveryCode, wrapWithCode } from "./service/recovery";
import { createService, inVault } from "./service/service";
import { serviceTransport } from "./service/transport";
import { accepts, addWrap, askDeletion, deleteVault, listVaults, makeVault, Tampered, unlock, type Vault } from "./service/vaults";

/** What this device keeps for the chats. */
export interface VaultDevice {
  /** The key used last for an account. */
  readKey(account: string): Promise<AccountKey | undefined>;
  /** `raw` only for a system whose key store takes nothing else. */
  writeKey(account: string, key: AccountKey, raw: Bytes): Promise<void>;
  removeKey(account: string): Promise<void>;
  /** The copy of a vault's chats, as ciphertext. */
  openCopy(vault: string): KeyValues;
}

/** Passkeys, where the platform has them. */
export interface Passkeys {
  usable(): Promise<boolean>;
  has(vaults: readonly Vault[]): boolean;
  /** Asks the user once. Throws when they refuse. */
  ask(vaults: readonly Vault[]): Promise<(vault: Vault) => Promise<Bytes | undefined>>;
  wrap(vault: string, name: string, raw: Bytes): Promise<Vault["wraps"][number]>;
}

export interface ChatSet extends Pick<Vault, "id" | "createdOn" | "usedOn" | "deletesOn"> {
  /** The one this device has open. */
  current: boolean;
}

/** The open chats, as the engine takes them. */
export interface ChatSession {
  /** The engine's `account`: under it the settings are stored. */
  vault: string;
  transport: ChatTransport;
  storage: ChatStorage;
}

export type VaultState =
  | { state: "checking" }
  | { state: "unreachable" }
  /** The service could not be verified. Nothing was sent. */
  | { state: "failed"; detail: string; /** The check that failed, if it was one of them. */ check?: ChannelCheckId }
  /** The service answered for another set of chats than the one unlocked. There is no way on. */
  | { state: "tampered" }
  | { state: "new" }
  /** Shown once. Nothing exists at the service yet. */
  | { state: "saveCode"; code: string }
  | { state: "locked"; vaults: readonly ChatSet[] }
  | {
    state: "open";
    session: ChatSession;
    /** All of the user's. Empty while the service cannot be reached. */
    vaults: readonly ChatSet[];
    /** Somebody had asked to delete these chats, and opening them stopped that. */
    deletionStopped?: boolean;
    /** Passkeys work here, none opened these chats, and the key is at hand: one can be added without the code. */
    canAddPasskey: boolean;
  };

export type VaultTrouble =
  | "wrongCode"
  /** No passkey here opens any of them. */
  | "noPasskey"
  | "passkeyRefused"
  /** Another device made or changed something meanwhile. The state is fresh already. */
  | "changed"
  /** Three new sets of chats within 23 hours. */
  | "limit"
  | "failed";

export type VaultStore = ReturnType<typeof createVaultStore>;

export function createVaultStore({ account, name, address, platform, device, passkeys }: {
  account: string;
  /** What the user sees beside their passkey. */
  name: string;
  address: string;
  platform: ServicePlatform;
  device: VaultDevice;
  passkeys?: Passkeys;
}) {
  const service = createService(platform, address);
  const state = signal<VaultState>({ state: "checking" });
  const error = signal<VaultTrouble | undefined>(undefined);
  const busy = signal(false);
  const usable = signal(false);
  void passkeys?.usable().then(usable.set);
  let closed = false;
  cleanup(() => { closed = true; });

  let vaults: readonly Vault[] = [];
  /** A key made here, until its code is saved. */
  let making: { id: string; code: string; raw: Bytes } | undefined;
  /** The open key, only while a passkey is offered. */
  let atHand: Bytes | undefined;

  const show = (next: VaultState) => { if (!closed) state.set(next); };
  const setsOf = (current?: string) => vaults.map(({ id, createdOn, usedOn, deletesOn }): ChatSet =>
    ({ id, createdOn, usedOn, deletesOn: id === current ? undefined : deletesOn, current: id === current }));
  const read = async () => { vaults = await listVaults(service); };
  const showLocked = () => show(vaults.length ? { state: "locked", vaults: setsOf() } : { state: "new" });

  const open = (key: AccountKey) => {
    const inside = inVault(service, accessSecret(key).then(({ secret }) => secret), () => void check());
    const storage = vaultChats({ service: inside, key, cipher: platform.cipher, copy: device.openCopy(key.vault) });
    show({
      state: "open", vaults: setsOf(key.vault), canAddPasskey: Boolean(atHand),
      deletionStopped: vaults.some(({ id, deletesOn }) => id === key.vault && deletesOn) || undefined,
      session: { vault: key.vault, storage, transport: serviceTransport({ service, inVault: inside, chats: storage, platform }) },
    });
  };
  const unlocked = async (key: AccountKey, raw: Bytes, byPasskey = false) => {
    await device.writeKey(account, key, raw);
    atHand = !byPasskey && await passkeys?.usable() ? raw : undefined;
    open(key);
  };
  const forget = async (key: AccountKey) => {
    await device.removeKey(account);
    const copy = device.openCopy(key.vault);
    for (const item of await copy.keys()) await copy.removeItem(item);
  };
  const explain = (failure: unknown) => {
    if (failure instanceof Tampered) show({ state: "tampered" });
    else if (failure instanceof NotVerified) show({ state: "failed", detail: failure.message, check: failure.check });
    else show({ state: "unreachable" });
  };

  /** From the start: whether this device's key still opens the chats it used before. */
  const check = async () => {
    show({ state: "checking" });
    error.set(undefined);
    try {
      const key = await device.readKey(account);
      try {
        await read();
        if (!key) return showLocked();
        if (await accepts(service, key)) return open(key);
        // Deleted, by another device. Else its key was replaced: the copy stays for when it is unlocked.
        if (!vaults.some(({ id }) => id === key.vault)) await forget(key);
        showLocked();
      } catch (failure) {
        // The copy can be read, and the chat itself says what is wrong with the service.
        if (key && failure instanceof ChatError) open(key);
        else throw failure;
      }
    } catch (failure) {
      explain(failure);
    }
  };
  void check();

  /** One action at a time. What it could not do is told beside the state. */
  const act = async (task: () => Promise<VaultTrouble | void>) => {
    if (busy()) return;
    batch(() => { busy.set(true); error.set(undefined); });
    try {
      error.set(await task() ?? undefined);
    } catch (failure) {
      if (failure instanceof Tampered) show({ state: "tampered" });
      else { console.error(failure); error.set("failed"); }
    } finally {
      busy.set(false);
    }
  };

  const make = () => {
    making = { id: crypto.randomUUID(), code: newRecoveryCode(), raw: newAccountKey() };
    show({ state: "saveCode", code: making.code });
  };
  const tryUnlock = async (opener: (vault: Vault) => Promise<Bytes | undefined>, none: VaultTrouble, byPasskey = false) => {
    const found = await unlock(service, vaults, opener);
    if (!found) return none;
    await unlocked(found.key, found.raw, byPasskey);
  };

  return {
    state, error, busy,
    /** False where passkeys do not work. Then nothing about them is shown. */
    canPasskey: usable,
    /** Whether one of the locked sets has a passkey to try. */
    hasPasskey: () => state().state === "locked" && usable() && passkeys!.has(vaults),
    retry: () => void check(),

    create: make,
    /** Makes another set of chats. The locked ones stay as they are: say so before. */
    startNew: make,
    codeSaved: () => act(async () => {
      if (!making) return;
      const { id, code, raw } = making;
      try {
        const key = await makeVault(service, id, raw, [await wrapWithCode(code, id, raw)], vaults);
        making = undefined;
        await read();
        await unlocked(key, raw);
      } catch (failure) {
        if (!(failure instanceof ChatError) || !["conflict", "rateLimit"].includes(failure.kind)) throw failure;
        await read();
        // An earlier try arrived, and only its answer was lost.
        if (failure.kind === "conflict" && vaults.some((vault) => vault.id === id)) return tryUnlock(async (vault) => vault.id === id ? raw : undefined, "changed");
        making = undefined;
        showLocked();
        return failure.kind === "conflict" ? "changed" : "limit";
      }
    }),
    back() {
      making = undefined;
      showLocked();
    },

    unlockWithCode: (text: string) => act(async () => {
      const code = readRecoveryCode(text);
      return code ? tryUnlock(({ id, wraps }) => openWithCode(code, id, wraps), "wrongCode") : "wrongCode";
    }),
    unlockWithPasskey: () => act(async () => {
      let opener;
      try {
        opener = await passkeys!.ask(vaults);
      } catch {
        return "passkeyRefused";
      }
      return tryUnlock(opener, "noPasskey", true);
    }),
    /** Needs `canAddPasskey`. */
    addPasskey: () => act(async () => {
      const current = state();
      const key = await device.readKey(account);
      if (current.state !== "open" || !atHand || !key) return;
      let wrap;
      try {
        wrap = await passkeys!.wrap(key.vault, name, atHand);
      } catch {
        return "passkeyRefused";
      }
      await addWrap(service, key, wrap);
      atHand = undefined;
      show({ ...current, canAddPasskey: false });
    }),
    skipPasskey() {
      atHand = undefined;
      const current = state();
      if (current.state === "open") show({ ...current, canAddPasskey: false });
    },

    /** Of a set of chats that this device cannot open: it goes after 90 days in which nobody uses it. */
    askDeletion: (id: string) => act(async () => {
      const deletesOn = await askDeletion(service, id);
      vaults = vaults.map((vault) => vault.id === id ? { ...vault, deletesOn } : vault);
      const current = state();
      if (current.state === "open") show({ ...current, vaults: setsOf(current.session.vault) });
      else showLocked();
    }),
    /** Deletes the open chats and their key, at once and for good. */
    deleteAll: () => act(async () => {
      const key = await device.readKey(account);
      if (!key) return;
      await deleteVault(service, key);
      await forget(key);
      atHand = undefined;
      await check();
    }),
  };
}
