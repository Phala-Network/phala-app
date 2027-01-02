// The signed-in account, as the chat needs it. The host app owns the sign-in.
import { batch, cleanup, platform, signal } from "nsh";
import type { ServiceProvider } from "../../shared/contracts";
import { NotKept } from "./engine/storage";
import type { TextKey } from "./i18n";

export type AccountProvider = Exclude<ServiceProvider, "custom">;

/** Where a key may still work. */
export interface KeyLeft {
  provider: AccountProvider;
  /** The account's name, where it is known. Only to be shown. */
  account?: string;
}

/** Shows which keys the providers could not delete, if any. Only then may they be forgotten. */
export type TellKeysLeft = (keys: readonly KeyLeft[]) => void;

/** The plan, or the balance. */
export type Funding = "subscription" | "credits";

/** What an approval lets the chat pay with: one workspace, and its plan or its balance. */
export interface PayerPlace {
  /** The same after another sign-in for the same, but for a workspace that the provider tells only the name of. */
  id: string;
  /** The workspace's name. */
  workspace: string;
  /** Absent where the provider does not say. */
  funding?: Funding;
  /** When the user approved it, where its name can be that of another one, too. */
  since?: number;
}

/** What the provider says of it now. What it does not say is absent. */
export interface PayerFacts {
  plan?: { name?: string; usedPercent?: number; resetsAt?: Date; /** Goes on with the balance by itself, as the user chose at the provider. */ overflows?: boolean; /** It covers no more requests. */ inactive?: boolean };
  /** The provider says that the workspace has none. */
  withoutPlan?: boolean;
  balance?: { amount: number; currency: string };
  /** No billing destination, or the provider denied access. */
  withoutBilling?: boolean;
  billingSlug?: string;
  reading?: boolean;
  failed?: boolean;
}

export type Payer = PayerPlace & PayerFacts;

export const offersBilling = (payer: Payer) => platform.os !== "ios" && !payer.withoutBilling;

export interface Account {
  /** Unique over both providers. Chats are kept per account. */
  id: string;
  provider: AccountProvider;
  name: string;
  email?: string;
  /** Those the user approved on this device, each with a key of its own. Never empty. */
  payers: readonly Payer[];
  /** The id of the one that pays. */
  paying: string;
}

export const payerOf = ({ payers, paying }: Account): Payer => {
  const payer = payers.find(({ id }) => id === paying) ?? payers[0];
  if (!payer) throw new Error("The account has nothing to pay with.");
  return payer;
};

/** Asks which one to add. With none to choose from it only says so. */
export type ChoosePayer = (options: readonly PayerPlace[]) => Promise<string | undefined>;

/** Adding a way to pay to the account in use. With `funding` it is for the workspace that pays now. */
export interface Adding {
  funding?: Funding;
}

/** Why a sign-in is aborted where only the page goes away, such as for the app's lock. */
export const PAGE_GONE = "the page is gone";

/** A sign-in that still waited for the user when the page went away. */
export interface Unfinished {
  provider: AccountProvider;
  goOn: (signal: AbortSignal, choose: ChoosePayer, showCode: (code: string) => void) => Promise<Account | undefined>;
}

/** Phala made a key that this device never got, so only the user can delete it. */
export class AnswerLost extends Error {}

export const ALL_PROVIDERS: readonly AccountProvider[] = ["phala", "redpill"];

export interface AccountService {
  retryRevocations?: boolean;
  /** Where one can sign in now. Without it at all. */
  providers?: readonly AccountProvider[];
  /** The account of the last session, if it is still signed in. */
  restore(): Promise<Account | undefined>;
  /** Ends a sign-in for which the page went away. */
  comeBack?(choose: ChoosePayer): Promise<Account | undefined>;
  /** Signs in in the browser. Another person than before is a change of account, also while adding.
      An account comes back exactly when the new sign-in is in use, also after an abort that came too late. */
  signIn(provider: AccountProvider, signal: AbortSignal, choose: ChoosePayer, adding?: Adding, showCode?: (code: string) => void): Promise<Account | undefined>;
  /** Where a sign-in does not end with the page. It waits until it goes on or the next one begins. */
  unfinished?(): Promise<Unfinished | undefined>;
  /** Calls back when another tab changed the sign-in, with what it is now. Returns how to end it. */
  onChange?(notice: (account: Account | undefined) => void): () => void;
  /** Absent where an account has one way to pay. */
  payers?: {
    /** From the next message on. */
    use(id: string): Promise<Account>;
    /** Not the one that pays. */
    remove(id: string): Promise<Account>;
    /** Ends given-up keys at the provider, those that no reply can be using. One that cannot be ended is told once, and tried
        again with the next start while somebody is signed in. */
    end(tell: TellKeysLeft): Promise<void>;
    /** Asks the provider what is left. */
    refresh(notice?: (account: Account | undefined) => void): Promise<Account | undefined>;
  };
  /** Forgets the sign-in here, then ends it at the providers. Where the page goes away meanwhile, the next start does it, and tells. */
  signOut(tell: TellKeysLeft): Promise<void>;
  /** Another tab signed out: forgets it here too, and nothing else. */
  leave?(): void;
  /** Opens the provider's page for adding credit. */
  openBilling(): Promise<void>;
  /** Opens the provider's page that lists and deletes keys. */
  openKeys(provider: AccountProvider): Promise<void>;
}

/** Longer than any reply takes: SPEC.md in services/chat. */
export const LAST_REPLY = 31 * 60_000;

/** What a device keeps for an account, as far as signing out needs it. */
interface AccountDevice {
  /** Deletes everything of the account, or of every account. */
  forget(account: string, everyone?: boolean): Promise<void>;
  /** `forget` deletes the copies of the other accounts' chats too. They are read from the service again. */
  clearsAllCopies?: boolean;
  /** How many other accounts have chats and keys here, where `forget` leaves them unless told otherwise. */
  otherAccounts?(account: string): Promise<number>;
  /** From now on nobody is told of the account's replies on this device. Called first, while the sign-in still holds, and waited for. */
  endNotices?(): Promise<void>;
  /** Calls back when another tab did that. Returns how to end it. */
  onForgotten?(notice: (account: string) => void): () => void;
  /** Keys that this device gave up and the providers could not delete. There is at least one. */
  onKeysLeft?: TellKeysLeft;
  /** The user gave a sign-in up that has left a key, as `AnswerLost` says. The page may show something else by now. */
  onAnswerLost?(): void;
}

export type AccountStore = ReturnType<typeof createAccountStore>;

export function createAccountStore(service: AccountService, device: AccountDevice) {
  const account = signal<Account | undefined>(undefined);
  const loading = signal(true);
  /** The provider whose sign-in page is open in the browser. */
  const waiting = signal<AccountProvider | undefined>(undefined);
  /** What the page in the browser must show too, where the sign-in has a code. */
  const code = signal<string | undefined>(undefined);
  const error = signal<TextKey | undefined>(undefined);
  /** A sign-in that was given up, until it is known whether it made a key. */
  const givenUp = signal<AbortController | undefined>(undefined);
  /** While the account is signed out. Nothing of it may be shown or written any more. */
  const leaving = signal(false);
  let attempt: AbortController | undefined;
  let gone = false;
  cleanup(() => { gone = true; attempt?.abort(PAGE_GONE); });
  cleanup(device.onForgotten?.((id) => {
    if (account()?.id !== id) return;
    service.leave?.();
    account.set(undefined);
  }) ?? (() => {}));
  cleanup(service.onChange?.((next) => { if (!leaving()) account.set(next); }) ?? (() => {}));

  /** The question which way to pay to add, and how to answer it. */
  const choosing = signal<{ options: readonly PayerPlace[]; answer: (id?: string) => void } | undefined>(undefined);
  const choose: ChoosePayer = (options) => new Promise((resolve) => batch(() => {
    loading.set(false);
    choosing.set({ options, answer: (id) => { choosing.set(undefined); resolve(id); } });
  }));
  /** What an answer is about may have changed while it was on its way. */
  const update = (next: Account | undefined) => { if (next && next.id === account()?.id && !leaving()) account.set(next); };
  const refresh = async () => update(await service.payers?.refresh(update).catch(() => undefined));

  const tell: TellKeysLeft = (keys) => { if (keys.length) device.onKeysLeft?.(keys); };
  const endKeys = async () => { await service.payers?.end(tell).catch(console.error); };
  if (service.retryRevocations) {
    const online = () => void endKeys();
    globalThis.addEventListener?.("online", online);
    const timer = setInterval(online, 60_000);
    cleanup(() => { clearInterval(timer); globalThis.removeEventListener?.("online", online); });
  }
  let ending: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(ending));
  /** One that has just paid ends later. */
  const gaveUpKeys = () => {
    clearTimeout(ending);
    ending = setTimeout(() => void endKeys(), LAST_REPLY + 1_000);
    void endKeys();
  };

  void (async () => {
    try {
      account.set(await service.restore());
    } catch {
      error.set("signIn.unread");
    }
    try {
      const next = await service.comeBack?.(choose);
      if (next) account.set(next);
    } catch (failure) {
      console.error(failure);
      error.set(failure instanceof NotKept ? "signIn.notKept" : "signIn.failed");
    }
    const left = await service.unfinished?.().catch((failure) => console.error(failure));
    loading.set(false);
    gaveUpKeys();
    if (left && !gone) void run(left.provider, left.goOn);
    await refresh();
  })();

  const cancel = () => {
    if (waiting()) givenUp.set(attempt);
    attempt?.abort();
    choosing()?.answer();
    waiting.set(undefined);
  };
  /** Resolves to whether it signed in. The account in use stays until the new one is ready. */
  async function run(provider: AccountProvider, work: Unfinished["goOn"]): Promise<boolean> {
    attempt?.abort();
    const mine = (attempt = new AbortController());
    const { signal } = mine;
    error.set(undefined);
    code.set(undefined);
    waiting.set(provider);
    try {
      const next = await work(signal, choose, (next) => { if (!signal.aborted) code.set(next); });
      if (!signal.aborted) waiting.set(undefined);
      if (!next) return false;
      account.set(next);
      void refresh();
      return true;
    } catch (failure) {
      if (!signal.aborted) {
        waiting.set(undefined);
        error.set(failure instanceof AnswerLost ? "signIn.answerLost" : "signIn.failed");
      } else if (failure instanceof AnswerLost) {
        device.onAnswerLost?.();
      }
      return false;
    } finally {
      if (givenUp() === mine) givenUp.set(undefined);
      // A key that was made for nothing is one too.
      gaveUpKeys();
    }
  }
  return {
    account, loading, waiting, code: () => waiting() && code(), ending: () => Boolean(givenUp()), error, leaving, cancel, choosing, refresh,
    clearsAllCopies: device.clearsAllCopies ?? false,
    get providers() { return service.providers ?? ALL_PROVIDERS; },

    signIn: (provider: AccountProvider, adding?: Adding) => run(provider, (signal, choose, showCode) => service.signIn(provider, signal, choose, adding, showCode)),

    /** Whether other ways to pay can be kept beside the one in use. */
    severalPayers: Boolean(service.payers),
    async usePayer(id: string) { update(await service.payers?.use(id)); },
    async removePayer(id: string) {
      update(await service.payers?.remove(id));
      gaveUpKeys();
    },

    /** Of how many other accounts the chats stay here when this one signs out. */
    async otherAccounts() { const id = account()?.id; return (id && await device.otherAccounts?.(id).catch(() => 0)) || 0; },

    /** An expired sign-in is none: only this deletes what the device keeps. With `everyone` that of all accounts. */
    async signOut(everyone = false) {
      const left = account();
      if (!left || leaving()) return;
      cancel();
      const quiet = device.endNotices?.().catch(console.error);
      // Takes the chats off the page first, so that nothing is written meanwhile.
      batch(() => { leaving.set(true); error.set(undefined); });
      const failed = (failure: unknown) => { console.error(failure); return true; };
      const kept = await device.forget(left.id, everyone).then(() => false, failed);
      await quiet;
      const signedIn = await service.signOut(tell).then(() => false, failed);
      batch(() => {
        account.set(undefined);
        leaving.set(false);
        if (kept || signedIn) error.set("signOut.left");
      });
    },

    openBilling: () => service.openBilling(),
    openKeys: (provider: AccountProvider) => service.openKeys(provider),
  };
}
