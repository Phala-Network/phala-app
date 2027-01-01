// What stands between the sign-in and the chats: a key that only the user's
// devices have. SPEC.md §2 "Vaults" in services/chat has the rules. The words
// "vault" and "account key" are for code only.
import { batch, cleanup, signal } from "nsh";
import { type ChatStorage, NotKept, type SharedValues } from "./engine/storage";
import { type ChannelCheckId, ChatError, type ChatTransport } from "./engine/types";
import type { Bytes } from "./service/bytes";
import { NotVerified, type ServicePlatform } from "./service/channel";
import { carryNote, deletionsWaiting, hasList, type VaultChats, vaultChats } from "./service/chats";
import { type AccountKey, accessSecret, newAccountKey } from "./service/keys";
import { PasskeyRefused, PasskeyUnfit } from "./service/passkey";
import { hasCodeForm, newRecoveryCode, openWithCode, readRecoveryCode, wrapWithCode } from "./service/recovery";
import { copyOnly, createService, inVault, notInvited, shutOut } from "./service/service";
import { type Shares, vaultShares } from "./service/shares";
import { serviceTransport } from "./service/transport";
import type { ErasedNews } from "./unsent";
import { addWrap, askDeletion, deleteVault, listVaults, makeVault, replaceKey, standingOf, Tampered, unlock, useInvitation, type Vault } from "./service/vaults";

/** What this device keeps for the chats of each account. */
export interface VaultDevice {
  /** The key used last for an account. */
  readKey(account: string): Promise<AccountKey | undefined>;
  /**
   * Not in place of the key to another vault, but for `instead`: false then, and nothing
   * is written. `raw` only for a system whose key store takes nothing else.
   */
  writeKey(account: string, key: AccountKey, raw: Bytes, instead?: string): Promise<boolean>;
  removeKey(account: string): Promise<void>;
  /** The copy of a vault's chats, as ciphertext. */
  openCopy(account: string, vault: string): SharedValues;
  /** What was written there and not sent. */
  openDrafts(account: string, vault: string): Promise<ChatStorage>;
  /** Where the app can be open in several tabs: what each tells the others of unsent messages. */
  tabsOf?(account: string, vault: string): ErasedNews;
  /** Deletes all of these, for every vault of the account, with the keys. What was opened before can write nothing any more. */
  forget(account: string, everyone?: boolean): Promise<void>;
  /** `forget` deletes the copies of all accounts, not only of this one. */
  clearsAllCopies?: boolean;
  otherAccounts?(account: string): Promise<number>;
  /** Calls back when another tab did that. Returns how to end it. */
  onForgotten?(notice: (account: string) => void): () => void;
}

/** What a passkey gave. */
export interface PasskeyOpener {
  /** The account key, if the passkey opens this vault as far as it was asked. */
  open(vault: Vault): Promise<Bytes | undefined>;
  /** Asks the user for more. False when there is no more. Throws like `ask`. */
  next(): Promise<boolean>;
}

/** Passkeys, where the platform has them. */
export interface Passkeys {
  usable(): Promise<boolean>;
  has(vaults: readonly Vault[]): boolean;
  /** Asks the user once. Throws `PasskeyRefused` or `PasskeyUnfit`. */
  ask(vaults: readonly Vault[]): Promise<PasskeyOpener>;
  /** Makes a passkey, and has the user use it once. Throws like `ask`. */
  wrap(vault: string, name: string, raw: Bytes): Promise<Vault["wraps"][number]>;
}

export interface ChatSet extends Pick<Vault, "id" | "createdOn" | "usedOn" | "deletesOn"> {
  /** The one this device has open. */
  current: boolean;
  /** When its recovery code was made, if the service says so. */
  codeMadeAt?: number;
}

/** The open chats, as the engine takes them. */
export interface ChatSession {
  /** The engine's `account`: under it the settings are stored. */
  vault: string;
  transport: ChatTransport;
  storage: ChatStorage;
  shares?: Shares;
}

export type VaultState =
  | { state: "checking" }
  | { state: "unreachable" }
  /** The service does not take the sign-in any more. What the device keeps stays. */
  | { state: "expired" }
  /** The service cannot have chats for this account, whatever the sign-in. */
  | { state: "unsupported" }
  /** Only invited people may use the service for now. `refused`: the code they gave is none, or all its places are taken. */
  | { state: "uninvited"; /** The device has a key and its copy, which can be read. */ hasCopy?: boolean; refused?: boolean }
  /** The service could not be verified. Nothing was sent. */
  | { state: "failed"; detail: string; /** The check that failed, if it was one of them, or what kept one from passing: the time of this device, or a part of the app that did not load. */ check?: ChannelCheckId | "clock" | "unloaded" }
  /** The service answered for another set of chats than the one unlocked. There is no way on. */
  | { state: "tampered" }
  | { state: "new" }
  /** Shown once. Nothing exists at the service yet. */
  | { state: "saveCode"; code: string }
  /** `hasCopy`: the device still has a key and its copy, which can be read. `vaults` is empty when the service does not know those chats. */
  | { state: "locked"; vaults: readonly ChatSet[]; hasCopy: boolean; /** This device's key was replaced: a new recovery code was made, and when if the service says so. */ replaced?: { at?: number } }
  | {
    state: "open";
    session: ChatSession;
    /** Only the device's copy, of chats that are locked. The service is not asked. */
    reading?: boolean;
    /** All of the user's. Empty while the service cannot be reached. */
    vaults: readonly ChatSet[];
    /** Somebody had asked to delete these chats, and opening them stopped that. */
    deletionStopped?: boolean;
    /** Passkeys work here, none opened these chats, and the key is at hand: one can be added without the code. */
    canAddPasskey: boolean;
    /** No recovery code opens these chats yet. False while the service cannot be reached. */
    codeMissing: boolean;
    /** The code to save for them, once offered, or in place of the one before. It opens nothing before `codeSaved`. */
    code?: string;
  };

export type VaultTrouble =
  | "wrongCode"
  /** It has not the length or the letters of one. */
  | "malformedCode"
  /** No passkey here opens any of them. */
  | "noPasskey"
  | "passkeyRefused"
  /** The passkey cannot protect a key: a recovery code can. */
  | "passkeyUnfit"
  /** The service could not be asked for the chats, so nothing was deleted. */
  | "deletionUnasked"
  /** No answer came, not even to a second try. */
  | "deletionUnknown"
  /** Another device made or changed something meanwhile. The state is fresh already. */
  | "changed"
  /** Three new sets of chats within 23 hours. */
  | "limit"
  /** The device could not store the key. */
  | "notKept"
  | "failed";

/** What opens the chats on a device without the key. `unknown`: they are not open here, or the service cannot be asked. */
export type WayBack = "code" | "passkey" | "none" | "unknown";

export type VaultStore = ReturnType<typeof createVaultStore>;

/** How long a tab looks for a key that another one is about to write: a second before it asks for the code, and half a minute after. */
const LOOK_EVERY = 500;
const LOOKS_BEFORE_ASKING = 2;
const LOOKS = 60;

export function createVaultStore({ account, name, addresses, platform, device, passkeys, askLoss }: {
  account: string;
  /** What the user sees beside their passkey. */
  name: string;
  addresses: readonly string[];
  platform: ServicePlatform;
  device: VaultDevice;
  passkeys?: Passkeys;
  /** Asks before the key to other chats, which this device could still read, is replaced. Undefined to leave all as it is. */
  askLoss: () => Promise<"replace" | "read" | undefined>;
}) {
  const service = createService(platform, addresses, account);
  const state = signal<VaultState>({ state: "checking" });
  const error = signal<VaultTrouble | undefined>(undefined);
  const busy = signal(false);
  const usable = signal(false);
  void passkeys?.usable().then(usable.set);
  let closed = false;
  cleanup(() => { closed = true; });

  let vaults: readonly Vault[] = [];
  let sharing: boolean | undefined;
  /** A key made here, until its chats exist. Another try takes the same, so that its passkey replaces the earlier one. */
  let making: { id: string; raw: Bytes; code?: string } | undefined;
  /** The open key, only while another way to it is offered. */
  let atHand: Bytes | undefined;
  /** The open chats. */
  let chats: VaultChats | undefined;
  /** The code shown is to take the place of the one before. */
  let replacing = false;
  /** The service may know the new key already, and this device not yet. */
  let renewing = false;

  /** The device keeps a key, whether or not the service knows its vault. */
  let hasKey = false;
  /** The service has a newer key to that vault. */
  let replaced: { at?: number } | undefined;
  /** How many checks began or were overtaken by chats that opened. Only the newest may act. */
  let checks = 0;

  const show = (next: VaultState) => { if (!closed) state.set(next); };
  const codeMadeAt = ({ wraps }: Vault) => Date.parse(wraps.find(({ kind }) => kind === "recovery")?.created_at ?? "") || undefined;
  const setsOf = (current?: string) => vaults.map((vault): ChatSet => {
    const { id, createdOn, usedOn, deletesOn } = vault;
    return { id, createdOn, usedOn, deletesOn: id === current ? undefined : deletesOn, current: id === current, codeMadeAt: codeMadeAt(vault) };
  });
  const read = async () => { ({ vaults, sharing } = await listVaults(service)); };
  /** The vault whose key the user agreed to lose here. */
  let givenUp: string | undefined;
  const showLocked = () => {
    // A late refusal of the chats before is no news.
    chats = undefined;
    show(vaults.length || hasKey ? { state: "locked", vaults: setsOf(), hasCopy: hasKey, ...replaced && { replaced } } : { state: "new" });
  };

  const lacksCode = (vault: string) => vaults.some(({ id, wraps }) => id === vault && !wraps.some(({ kind }) => kind === "recovery"));

  /** What the list of the service says of an open vault. */
  const about = (vault: string) => ({
    vaults: setsOf(vault), codeMissing: lacksCode(vault), deletionStopped: vaults.some(({ id, deletesOn }) => id === vault && deletesOn) || undefined,
  });

  /** Lets the next key open what waits on this device. What fails there keeps nobody out of the chats: it is kept, and the settings say so. */
  const carry = async (from: AccountKey | undefined, to: AccountKey) => {
    if (closed || from?.vault !== to.vault || from.version >= to.version) return;
    await carryNote(device.openCopy(account, to.vault), from, to).catch(console.error);
  };
  /** The key of the chats that are open, or were last. */
  let opened: AccountKey | undefined;
  const open = async (key: AccountKey, canAddPasskey = false) => {
    // Something may have been noted with the key before, until now.
    await carry(opened, key);
    // Signed out meanwhile: opening the copy would make it anew.
    if (closed) return;
    opened = key;
    checks++;
    const inside = inVault(service, accessSecret(key).then(({ secret }) => secret), () => {
      // Chats that are open no more may still wait for an answer.
      if (chats === storage && !renewing) void check();
    });
    const storage = chats = vaultChats({ service: inside, key, cipher: platform.cipher, copy: device.openCopy(account, key.vault) });
    show({
      state: "open", ...about(key.vault), canAddPasskey,
      session: {
        vault: key.vault, storage, transport: serviceTransport({ service, inVault: inside, chats: storage, platform }),
        shares: vaultShares({ service: inside, vault: key.vault, cipher: platform.cipher, keyOf: storage.keyOf }),
      },
    });
  };
  /** Opens the copy of the locked chats, to read. */
  const readCopy = async () => {
    const key = await device.readKey(account);
    if (!key || closed) return;
    const storage = chats = vaultChats({ service: copyOnly, key, cipher: platform.cipher, copy: device.openCopy(account, key.vault) });
    show({
      state: "open", reading: true, vaults: [], canAddPasskey: false, codeMissing: false,
      session: { vault: key.vault, storage, transport: serviceTransport({ service: copyOnly, inVault: copyOnly, chats: storage, platform }) },
    });
  };
  /** Whether the key to this vault may be written: a device keeps one, and the copy of other chats cannot be read without theirs. */
  const mayKeep = async (vault: string): Promise<boolean> => {
    for (;;) {
      const kept = await device.readKey(account);
      // Signed out meanwhile: nothing of it may stay.
      if (closed) return false;
      if (!kept || kept.vault === vault || kept.vault === givenUp) return true;
      const answer = await askLoss();
      if (closed) return false;
      // Another tab may have written another key while the question stood.
      if (answer === "replace") givenUp = kept.vault;
      else {
        if (answer === "read") await readCopy();
        return false;
      }
    }
  };
  const isReading = () => {
    const current = state();
    return current.state === "open" && Boolean(current.reading);
  };
  /** Resolves to whether the chats are open. Else nothing has changed here. */
  const unlocked = async (key: AccountKey, raw: Bytes, byPasskey = false): Promise<boolean> => {
    // Another tab may write another key after the question: then it is asked again.
    do {
      if (!await mayKeep(key.vault)) return false;
      await carry(await device.readKey(account), key);
    } while (!await device.writeKey(account, key, raw, givenUp));
    const canAddPasskey = !byPasskey && Boolean(await passkeys?.usable());
    atHand = canAddPasskey ? raw : undefined;
    await open(key, canAddPasskey);
    return true;
  };
  /** Changes what is told beside the open chats. */
  const amend = (change: Partial<Extract<VaultState, { state: "open" }>>) => {
    const current = state();
    if (current.state === "open") show({ ...current, ...change });
  };
  /**
   * Deletes what this device keeps of a vault that was deleted, the key last: what was
   * cut short goes on with the next check. A key to another vault stays, as another tab
   * may have written it meanwhile.
   */
  const forget = async ({ vault }: AccountKey) => {
    if (closed) return;
    const copy = device.openCopy(account, vault);
    for (const item of await copy.keys()) await copy.removeItem(item);
    if (closed) return;
    const drafts = await device.openDrafts(account, vault).catch(() => undefined);
    for (const { chat } of await drafts?.heads() ?? []) await drafts!.remove({ chat, any: true });
    if (closed || (await device.readKey(account))?.vault !== vault || closed) return;
    await device.removeKey(account);
  };
  /** The key and the copy stay, and the chats go from the page: with a code they come back. */
  const showUninvited = (refused?: boolean) => {
    chats = undefined;
    show({ state: "uninvited", ...hasKey && { hasCopy: true }, ...refused && { refused } });
  };
  const explain = (failure: unknown) => {
    if (failure instanceof Tampered) show({ state: "tampered" });
    else if (failure instanceof NotVerified) show({ state: "failed", detail: failure.message, check: failure.check });
    else if (failure instanceof ChatError && (failure.kind === "clock" || failure.kind === "unloaded")) show({ state: "failed", detail: failure.message, check: failure.kind });
    else if (failure instanceof ChatError && failure.kind === "accountUnsupported") show({ state: "unsupported" });
    else if (notInvited(failure)) showUninvited();
    else show({ state: failure instanceof ChatError && failure.kind === "unauthorized" ? "expired" : "unreachable" });
  };

  /**
   * The service has a newer key than this device. If another tab made it, that tab writes
   * it here a moment after the service took it: then the chats open, and no code is asked for.
   */
  const lookForKey = async (old: AccountKey, over: () => boolean) => {
    const appears = async (looks: number, needless: () => boolean) => {
      for (; looks > 0; looks--) {
        await new Promise((resolve) => setTimeout(resolve, LOOK_EVERY));
        if (needless()) return false;
        const key = await device.readKey(account);
        if (key && (key.vault !== old.vault || key.version > old.version)) return !needless();
      }
      return false;
    };
    if (await appears(LOOKS_BEFORE_ASKING, over)) return check();
    if (over()) return;
    showLocked();
    // An unlocking that is under way here writes the key too.
    appears(LOOKS, () => over() || busy() || state().state !== "locked").then((found) => found ? check() : undefined, console.error);
  };

  /**
   * From the start: whether this device's key still opens the chats it used before. With
   * `first` they are shown meanwhile as without a connection, if this device has read them.
   */
  const check = async (first = false): Promise<void> => {
    // The sign-in may be another account's by now, which knows nothing of these chats.
    if (closed) return;
    let own = ++checks;
    givenUp = undefined;
    const over = () => closed || own !== checks;
    show({ state: "checking" });
    error.set(undefined);
    let key: AccountKey | undefined;
    let shown = false;
    try {
      key = await device.readKey(account);
      if (over()) return;
      hasKey = Boolean(key);
      shown = first && Boolean(key) && await hasList(device.openCopy(account, key!.vault)).catch(() => false);
      if (over()) return;
      if (shown) {
        await open(key!);
        own = checks;
      }
      const listed = await listVaults(service);
      if (over()) return;
      ({ vaults, sharing } = listed);
      const newer = vaults.find(({ id, keyVersion }) => id === key?.vault && keyVersion > key.version);
      replaced = newer && { at: codeMadeAt(newer) };
      const standing = key && await standingOf(service, key);
      if (over()) return;
      if (standing === "open") return shown ? amend(about(key!.vault)) : await open(key!);
      // Else as when chats that are open are locked: they go from the page first.
      if (shown) return check();
      // Else the key and the copy stay: for when the chats are unlocked, or the service knows them again.
      if (standing !== "deleted") return newer ? await lookForKey(key!, over) : showLocked();
      await forget(key!);
      if (!over()) return check();
    } catch (failure) {
      if (over()) return;
      // The copy can be read, and the chat itself says what is wrong with the service. It has no place for a code.
      if (key && failure instanceof ChatError && !notInvited(failure)) return shown ? undefined : await open(key);
      explain(failure);
    }
  };
  const started = check(true);

  /** One action at a time, once it is known what the service has. What it could not do is told beside the state. */
  const act = async (task: () => Promise<VaultTrouble | void>) => {
    if (busy()) return;
    batch(() => { busy.set(true); error.set(undefined); });
    try {
      await started;
      error.set(await task() ?? undefined);
    } catch (failure) {
      if (failure instanceof Tampered) show({ state: "tampered" });
      else { console.error(failure); error.set(failure instanceof NotKept ? "notKept" : "failed"); }
    } finally {
      // A yes is for this action, and for the code that is shown next.
      if (state().state !== "saveCode") givenUp = undefined;
      busy.set(false);
    }
  };

  const newKey = () => making ??= { id: crypto.randomUUID(), raw: newAccountKey() };
  const make = () => act(async () => {
    if (!await mayKeep(newKey().id)) return;
    const code = newKey().code = newRecoveryCode();
    show({ state: "saveCode", code });
  });
  /** Makes the chats for a new key that `wrap` opens. */
  const start = async ({ id, raw }: { id: string; raw: Bytes }, wrap: Vault["wraps"][number], byPasskey: boolean): Promise<VaultTrouble | void> => {
    if (!await mayKeep(id)) return;
    try {
      const key = await makeVault(service, id, raw, [wrap], vaults);
      await read();
      making = undefined;
      if (!await unlocked(key, raw, byPasskey) && !isReading()) showLocked();
    } catch (failure) {
      if (!(failure instanceof ChatError) || !["conflict", "rateLimit"].includes(failure.kind)) throw failure;
      await read();
      // An earlier try arrived, and only its answer was lost.
      if (failure.kind === "conflict" && vaults.some((vault) => vault.id === id)) return tryUnlock(async (vault) => vault.id === id ? raw : undefined, "changed", byPasskey);
      making = undefined;
      showLocked();
      return failure.kind === "conflict" ? "changed" : "limit";
    }
  };
  /** What a passkey was asked for, or why it did not give it. */
  const withPasskey = async <T>(ask: Promise<T>): Promise<{ given: T } | { trouble: VaultTrouble }> => {
    try {
      return { given: await ask };
    } catch (failure) {
      if (failure instanceof PasskeyRefused) return { trouble: "passkeyRefused" };
      if (failure instanceof PasskeyUnfit) return { trouble: "passkeyUnfit" };
      throw failure;
    }
  };
  /** Asks for a passkey of these vaults, until what it gives is enough for `attempt`. */
  const askPasskeys = <T>(asked: readonly Vault[], attempt: (open: PasskeyOpener["open"]) => Promise<T | undefined>) => withPasskey((async () => {
    const opener = await passkeys!.ask(asked);
    for (;;) {
      const found = await attempt(opener.open);
      if (found || !await opener.next()) return found;
    }
  })());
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
    /** Whether one of the locked sets has a recovery code. */
    hasCode: () => state().state === "locked" && vaults.some(({ id }) => !lacksCode(id)),
    retry: () => void check(),
    /** Somebody gave an invitation code. */
    invite: (code: string) => act(async () => {
      try {
        await useInvitation(service, code);
      } catch (failure) {
        if (!notInvited(failure)) throw failure;
        showUninvited(true);
        return;
      }
      await check();
    }),
    /** Opens the copy of the locked chats, to read. `retry` leaves it. */
    readCopy: () => act(readCopy),
    /** What only this device has of the chats is lost with its key. */
    onlyHere() {
      const current = state();
      return current.state === "locked" || current.state === "uninvited" ? Boolean(current.hasCopy) : isReading();
    },
    /** How many chats were deleted here and are still at the service. */
    async deletionsWaiting() {
      try {
        const key = await device.readKey(account);
        return key ? await deletionsWaiting(device.openCopy(account, key.vault)) : 0;
      } catch {
        return 0;
      }
    },
    /** Whether the service offers links to copies of chats. Nothing until it has said so. */
    sharing: () => sharing,
    wayBack(): WayBack {
      const current = state();
      const wraps = current.state === "open" ? vaults.find(({ id }) => id === current.session.vault)?.wraps : undefined;
      if (!wraps) return "unknown";
      return wraps.some(({ kind }) => kind === "recovery") ? "code" : wraps.length ? "passkey" : "none";
    },

    create: make,
    /** Makes another set of chats. The locked ones stay as they are: say so before. */
    startNew: make,
    /** The way without a code, for the first chats and for another set. The user is asked twice: to make the passkey, and to use it. */
    createWithPasskey: () => act(async () => {
      const made = newKey();
      if (!await mayKeep(made.id)) return;
      const wrap = await withPasskey(passkeys!.wrap(made.id, name, made.raw));
      if ("trouble" in wrap) return wrap.trouble;
      return start(made, wrap.given, true);
    }),
    /** Offers a code for the open chats, where `codeMissing`. Asks for their passkey. Where nothing opens them yet, the code comes with a new key. */
    offerCode: () => act(async () => {
      const current = state();
      if (current.state !== "open") return;
      if (atHand) return amend({ code: newRecoveryCode() });
      const vault = vaults.filter(({ id }) => id === current.session.vault);
      if (!vault[0]?.wraps.length) {
        replacing = true;
        return amend({ code: newRecoveryCode() });
      }
      if (!usable() || !passkeys!.has(vault)) return "noPasskey";
      const found = await askPasskeys(vault, (open) => open(vault[0]!));
      if ("trouble" in found) return found.trouble;
      atHand = found.given;
      if (!atHand) return "noPasskey";
      amend({ code: newRecoveryCode() });
    }),
    /** Goes on to the end once called, also when `back` closes what shows the code meanwhile. */
    codeSaved: () => act(async () => {
      const current = state();
      if (current.state === "saveCode" && making) return start(making, await wrapWithCode(current.code, making.id, making.raw), false);
      const raw = replacing ? newAccountKey() : atHand;
      const isNew = replacing;
      if (current.state !== "open" || !current.code || !raw) return;
      const key = await device.readKey(account);
      if (!key) return;
      const wrap = await wrapWithCode(current.code, key.vault, raw);
      if (isNew) {
        renewing = true;
        try {
          const next = await replaceKey(service, key, raw, [wrap], async (next) => {
            // Before the service knows it: after that only this key opens the chats.
            await carry(key, next);
            return chats!.wrapFor(next);
          });
          // The code is the only way in now, whatever the last list said.
          vaults = vaults.map((vault) => vault.id === next.vault ? { ...vault, keyVersion: next.version, wraps: [wrap] } : vault);
          const opened = await unlocked(next, raw);
          replacing = false;
          if (!opened && !isReading()) await check();
          // For the day of the code. The chats are open without it.
          if (opened) read().then(() => amend({ vaults: setsOf(next.vault) }), console.error);
        } catch (failure) {
          if (!shutOut(failure)) throw failure;
          // Another device was first, or an earlier try arrived and only its answer was lost.
          replacing = false;
          await check();
        } finally {
          renewing = false;
        }
        return;
      }
      await addWrap(service, key, wrap);
      atHand = undefined;
      await read();
      amend({ vaults: setsOf(key.vault), code: undefined, codeMissing: false });
    }),
    /**
     * Offers a new code in place of the one before. With `codeSaved` the earlier code and
     * every passkey stop to open the chats, and other devices ask for the new code. A
     * reply being written is still saved, but can no longer be followed.
     */
    replaceCode() {
      replacing = true;
      amend({ code: newRecoveryCode() });
    },
    /** Reads again what opens the chats: another device may have saved a code. */
    readWays: () => act(async () => {
      await read();
      const current = state();
      if (current.state === "open") amend({ vaults: setsOf(current.session.vault), codeMissing: lacksCode(current.session.vault) });
    }),
    /** Drops the code that is shown. */
    back() {
      atHand = undefined;
      replacing = false;
      givenUp = undefined;
      if (state().state === "open") return amend({ code: undefined });
      making = undefined;
      showLocked();
    },

    unlockWithCode: (text: string) => act(async () => {
      const code = readRecoveryCode(text);
      if (!code) return hasCodeForm(text) ? "wrongCode" : "malformedCode";
      // Another device may have made this code while the page stood here.
      await read();
      return tryUnlock(({ id, wraps }) => openWithCode(code, id, wraps), "wrongCode");
    }),
    unlockWithPasskey: () => act(async () => {
      const found = await askPasskeys(vaults, (open) => unlock(service, vaults, open));
      if ("trouble" in found) return found.trouble;
      if (!found.given) return "noPasskey";
      await unlocked(found.given.key, found.given.raw, true);
    }),
    /** Needs `canAddPasskey`. */
    addPasskey: () => act(async () => {
      const current = state();
      const key = await device.readKey(account);
      if (current.state !== "open" || !atHand || !key) return;
      const wrap = await withPasskey(passkeys!.wrap(key.vault, name, atHand));
      if ("trouble" in wrap) return wrap.trouble;
      await addWrap(service, key, wrap.given);
      atHand = undefined;
      amend({ canAddPasskey: false });
    }),
    skipPasskey() {
      atHand = undefined;
      amend({ canAddPasskey: false });
    },

    /** Of a set of chats that this device cannot open: it goes after 90 days in which nobody uses it. */
    askDeletion: (id: string) => act(async () => {
      const deletesOn = await askDeletion(service, id);
      vaults = vaults.map((vault) => vault.id === id ? { ...vault, deletesOn } : vault);
      const current = state();
      if (current.state === "open") show({ ...current, vaults: setsOf(current.session.vault) });
      else showLocked();
    }),
    /** Deletes the open chats and their key, at once and for good. `onDelete` comes first, and nothing is deleted when it rejects. */
    deleteAll: (onDelete: () => Promise<void>) => act(async () => {
      const key = await device.readKey(account);
      if (!key) return;
      // Without a connection nothing is sent, so that it is known that nothing was deleted.
      try {
        await listVaults(service);
      } catch (failure) {
        if (failure instanceof ChatError && failure.kind === "network") return "deletionUnasked";
        throw failure;
      }
      await onDelete();
      if (!await deleteVault(service, key)) return "deletionUnknown";
      await forget(key);
      atHand = undefined;
      await check();
    }),
  };
}
