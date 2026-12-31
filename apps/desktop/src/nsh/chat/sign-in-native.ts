// Sign-in in the desktop app: the browser flow of its profiles, with a key of the
// chat's own. The key never comes here: `ext/pap-host/src/chat.rs`.
import { AuthoredError } from "../../shared/lib/error-message";
import { type AccountLoginDetails, type AccountWorkspace, type ConfidentialProfileInput, type DesktopApi, SERVICE_PROVIDERS } from "../../shared/contracts";
import type { Account, AccountProvider, AccountService, Payer } from "./account-store";
import type { SealedValues } from "./device-native";

/** The desktop app's side of it. */
type ChatSignIn = Pick<DesktopApi, "beginAccountLogin" | "pollAccountLogin" | "cancelAccountLogin" | "openTopUp"> & NonNullable<DesktopApi["chatSignIn"]>;

interface Kept {
  account: Account;
  /** Whose billing page to open, as the provider's addresses name it. */
  billing?: string;
}

const PLACE = "chat account";
const ACCOUNT = "account";
const POLL_MS = 1_000;

const pause = () => new Promise<void>((resolve) => setTimeout(resolve, POLL_MS));

function keptOf(provider: AccountProvider, { auth }: AccountLoginDetails, workspace: AccountWorkspace | undefined): Kept {
  if (auth.kind !== "oauth") throw new AuthoredError("The sign-in gave no account.");
  const { scope } = auth;
  const payer: Payer = { id: "only", workspace: workspace?.name ?? scope?.workspace ?? "" };
  return {
    account: { id: `${provider}-${auth.accountId}`, provider, name: auth.accountName ?? SERVICE_PROVIDERS[provider].label, payers: [payer], paying: payer.id },
    billing: (provider === "phala" ? scope?.workspaceSlug : scope?.organizationSlug) ?? undefined,
  };
}

export function nativeSignIn(api: ChatSignIn, files: SealedValues): AccountService {
  let kept: Kept | undefined;
  return {
    async restore() {
      const { state, items } = await files.open(PLACE);
      if (state === "locked") throw new Error("This device does not give its keys now.");
      const saved = items?.find(([key]) => key === ACCOUNT)?.[1];
      kept = saved ? JSON.parse(saved) : undefined;
      return kept?.account;
    },
    async signIn(provider, signal) {
      const { label, presetUrl } = SERVICE_PROVIDERS[provider];
      const profile: ConfidentialProfileInput = { id: "chat", name: label, provider, remoteUrl: presetUrl ?? "" };
      const { id } = await api.beginAccountLogin(profile);
      try {
        let details: AccountLoginDetails | null = null;
        while (!details) {
          await pause();
          signal.throwIfAborted();
          details = await api.pollAccountLogin(id);
        }
        signal.throwIfAborted();
        const { workspaces } = details;
        const workspace = workspaces.find(({ isDefault }) => isDefault) ?? workspaces[0];
        const next = keptOf(provider, details, workspace);
        await api.finish(id, next.account.id, profile, workspace?.id);
        kept = next;
      } catch (error) {
        await api.cancelAccountLogin(id).catch(() => undefined);
        throw error;
      }
      // Without a key store the user signs in again with the next start.
      if ((await files.open(PLACE)).state === "keyMissing") await files.clear(PLACE);
      if ((await files.open(PLACE)).state === "ready") await files.set(PLACE, ACCOUNT, JSON.stringify(kept));
      return kept.account;
    },
    async signOut() {
      kept = undefined;
      // The key ends also where the file stays.
      const done = await Promise.allSettled([files.clear(PLACE), api.signOut()]);
      const failed = done.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
    },
    async openBilling() {
      if (kept) await api.openTopUp(kept.account.provider, kept.billing);
    },
  };
}
