// The signed-in account, as the chat needs it. The host app owns the sign-in.
import { cleanup, signal } from "nsh";
import type { ServiceProvider } from "../../shared/contracts";
import { t, type TextKey } from "./i18n";

export type AccountProvider = Exclude<ServiceProvider, "custom">;

export interface Account {
  /** Unique over both providers. Chats are kept per account. */
  id: string;
  provider: AccountProvider;
  name: string;
  email?: string;
  workspaces: readonly { id: string; name: string }[];
  workspaceId: string;
  plan?: { name: string; usedPercent: number; resets: string };
  balanceUsd?: number;
}

export interface AccountService {
  /** The account of the last session, if it is still signed in. */
  restore(): Promise<Account | undefined>;
  /** Signs in in the browser. */
  signIn(provider: AccountProvider, signal: AbortSignal): Promise<Account>;
  signOut(): Promise<void>;
  useWorkspace(id: string): Promise<Account>;
  /** Opens the provider's page for adding credit. */
  openBilling(): Promise<void>;
}

export type AccountStore = ReturnType<typeof createAccountStore>;

export function createAccountStore(service: AccountService) {
  const account = signal<Account | undefined>(undefined);
  const loading = signal(true);
  /** The provider whose sign-in page is open in the browser. */
  const waiting = signal<AccountProvider | undefined>(undefined);
  const error = signal<TextKey | undefined>(undefined);
  let attempt: AbortController | undefined;
  cleanup(() => attempt?.abort());

  void service.restore().then((restored) => account.set(restored), () => error.set("signIn.unread"))
    .finally(() => loading.set(false));

  const cancel = () => {
    attempt?.abort();
    waiting.set(undefined);
  };
  return {
    account, loading, waiting, error, cancel,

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

    async signOut() {
      await service.signOut();
      account.set(undefined);
    },

    async useWorkspace(id: string) {
      account.set(await service.useWorkspace(id));
    },

    openBilling: () => service.openBilling(),
  };
}

/** What is left, in the words of the app's account page. */
export function allowance(account: Account): string {
  if (account.plan) return t("account.plan", { plan: account.plan.name, percent: account.plan.usedPercent });
  return account.balanceUsd === undefined ? "" : t("account.balance", { amount: `$${account.balanceUsd.toFixed(2)}` });
}

export const workspaceName = (account: Account) =>
  account.workspaces.find(({ id }) => id === account.workspaceId)?.name ?? "";
