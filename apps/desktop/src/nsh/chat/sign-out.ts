// Signing out: it takes everything of the account off this device, in the apps also the copies of other accounts' chats, so it says first what that costs.
import { choose } from "../ui/alert";
import type { AccountStore } from "./account-store";
import { t } from "./i18n";
import type { VaultStore } from "./vault-store";

/**
 * `unsent`: whether messages or drafts would be lost, as far as that is known.
 * `onSaveCode` shows the recovery code, where the chats are open and have none yet.
 */
export async function askSignOut({ accounts, vault, unsent, onSaveCode }: { accounts: AccountStore; vault?: VaultStore; unsent?: boolean; onSaveCode?: () => void }) {
  // No chats exist yet, or none that this device could keep.
  if (vault?.state().state === "new") return accounts.signOut();
  const way = vault?.wayBack() ?? "unknown";
  const lacksCode = onSaveCode && (way === "passkey" || way === "none");
  const answer = await choose({
    title: t("signOut.title"),
    description: [t("signOut.about"), t(`signOut.way.${way}`), ...vault?.onlyHere() ? [t("signOut.onlyHere")] : [], ...unsent === false ? [] : [t(unsent ? "signOut.unsent" : "signOut.maybeUnsent")], ...accounts.clearsAllCopies ? [t("signOut.others")] : []].join("\n\n"),
    cancel: t("common.cancel"),
    answers: [...lacksCode ? [{ id: "code" as const, label: t("vault.code") }] : [], { id: "out", label: t("common.signOut"), destructive: true }],
  });
  if (answer === "code") onSaveCode?.();
  else if (answer === "out") await accounts.signOut();
}
