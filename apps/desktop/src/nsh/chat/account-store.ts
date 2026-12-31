// The signed-in account, as the chat needs it. The host app owns the sign-in.
import { batch, cleanup, signal } from "nsh";
import type { ServiceProvider } from "../../shared/contracts";
import { formatMoney } from "../../shared/lib/intl";
import { t, type TextKey } from "./i18n";

export type AccountProvider = Exclude<ServiceProvider, "custom">;

export interface Account {
  /** Unique over both providers. Chats are kept per account. */
  id: string;
  provider: AccountProvider;
  name: string;
  email?: string;
  /** The name of the one that pays. A sign-in is for one: another takes another sign-in. */
  workspace: string;
  plan?: { name: string; usedPercent: number; resets: string };
  balanceUsd?: number;
}

export interface AccountService {
  /** The account of the last session, if it is still signed in. */
  restore(): Promise<Account | undefined>;
  /** Signs in in the browser. */
  signIn(provider: AccountProvider, signal: AbortSignal): Promise<Account>;
  /** Forgets the sign-in here, then ends it at the provider. */
  signOut(): Promise<void>;
  /** Another tab signed out: forgets it here too, and nothing else. */
  leave?(): void;
  /** Opens the provider's page for adding credit. */
  openBilling(): Promise<void>;
}

/** What a device keeps for an account, as far as signing out needs it. */
export interface AccountDevice {
  /** Deletes everything of the account. */
  forget(account: string): Promise<void>;
  /** `forget` deletes the copies of the other accounts' chats too. They are read from the service again. */
  clearsAllCopies?: boolean;
  /** Calls back when another tab did that. Returns how to end it. */
  onForgotten?(notice: (account: string) => void): () => void;
}

export type AccountStore = ReturnType<typeof createAccountStore>;

export function createAccountStore(service: AccountService, device: AccountDevice) {
  const account = signal<Account | undefined>(undefined);
  const loading = signal(true);
  /** The provider whose sign-in page is open in the browser. */
  const waiting = signal<AccountProvider | undefined>(undefined);
  const error = signal<TextKey | undefined>(undefined);
  /** While the account is signed out. Nothing of it may be shown or written any more. */
  const leaving = signal(false);
  let attempt: AbortController | undefined;
  cleanup(() => attempt?.abort());
  cleanup(device.onForgotten?.((id) => {
    if (account()?.id !== id) return;
    service.leave?.();
    account.set(undefined);
  }) ?? (() => {}));

  void service.restore().then((restored) => account.set(restored), () => error.set("signIn.unread"))
    .finally(() => loading.set(false));

  const cancel = () => {
    attempt?.abort();
    waiting.set(undefined);
  };
  return {
    account, loading, waiting, error, leaving, cancel,
    clearsAllCopies: device.clearsAllCopies ?? false,

    /** Resolves to whether it signed in. The account in use stays until the new one is ready. */
    async signIn(provider: AccountProvider): Promise<boolean> {
      attempt?.abort();
      const { signal } = (attempt = new AbortController());
      error.set(undefined);
      waiting.set(provider);
      try {
        const next = await service.signIn(provider, signal);
        if (signal.aborted) return false;
        account.set(next);
        waiting.set(undefined);
        return true;
      } catch {
        if (!signal.aborted) {
          waiting.set(undefined);
          error.set("signIn.failed");
        }
        return false;
      }
    },

    /** An expired sign-in is none: only this deletes what the device keeps. */
    async signOut() {
      const left = account();
      if (!left || leaving()) return;
      // Takes the chats off the page first, so that nothing is written meanwhile.
      batch(() => { leaving.set(true); error.set(undefined); });
      const failed = (failure: unknown) => { console.error(failure); return true; };
      const kept = await device.forget(left.id).then(() => false, failed);
      const signedIn = await service.signOut().then(() => false, failed);
      batch(() => {
        account.set(undefined);
        leaving.set(false);
        if (kept || signedIn) error.set("signOut.left");
      });
    },

    openBilling: () => service.openBilling(),
  };
}

/** What is left, in the words of the app's account page. */
export function allowance(account: Account): string {
  if (account.plan) return t("account.plan", { plan: account.plan.name, percent: account.plan.usedPercent });
  return account.balanceUsd === undefined ? "" : t("account.balance", { amount: formatMoney(account.balanceUsd) });
}
