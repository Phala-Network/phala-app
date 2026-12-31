// Signing out: it takes everything of the account off this device, in the apps also the copies of other accounts' chats, so it says first what that costs.
import { choose } from "../ui/alert";
import { notify } from "../ui/Notifications";
import type { AccountStore } from "./account-store";
import { t } from "./i18n";
import type { SharedLinks } from "./share/links";
import type { VaultStore } from "./vault-store";

/** Whether links may be active that could not be listed. Where the chats are closed, so is the list, and only the service can say whether it offers any. */
export const unsureOfLinks = async (links?: Pick<SharedLinks, "fresh">, vault?: Pick<VaultStore, "sharing">) =>
  !await links?.fresh() && (vault?.sharing() ?? Boolean(links));

/**
 * `unsent`: whether messages or drafts would be lost, as far as that is known.
 * `links`: the copies of chats that others can open, which stay.
 * `onSaveCode` shows the recovery code, where the chats are open and have none yet.
 */
export async function askSignOut({ accounts, vault, unsent, links, onSaveCode }: { accounts: AccountStore; vault?: VaultStore; unsent?: boolean; links?: SharedLinks; onSaveCode?: () => void }) {
  // No chats of this account exist yet, or none that this device could keep.
  const isNew = vault?.state().state === "new";
  const others = await accounts.keepsOthers();
  if (isNew && !others) return accounts.signOut();
  const way = vault?.wayBack() ?? "unknown";
  const lacksCode = onSaveCode && (way === "passkey" || way === "none");
  const unsure = await unsureOfLinks(links, vault);
  const shared = links?.active().length ?? 0;
  const deletions = await vault?.deletionsWaiting() ?? 0;
  const answer = await choose({
    title: t(isNew ? "common.signOut" : "signOut.title"),
    description: isNew ? t("signOut.kept") : [
      t("signOut.about"), t(`signOut.way.${way}`), ...vault?.onlyHere() ? [t("signOut.onlyHere")] : [],
      ...unsent === false ? [] : [t(unsent ? "signOut.unsent" : "signOut.maybeUnsent")],
      ...deletions ? [t("signOut.deletions", { count: deletions })] : [],
      ...shared ? [t("signOut.links", { count: shared })] : [], ...unsure ? [t("signOut.maybeLinks")] : [],
      ...accounts.clearsAllCopies ? [t("signOut.others")] : [], ...others ? [t("signOut.kept")] : [],
    ].join("\n\n"),
    cancel: t("common.cancel"),
    answers: [...lacksCode ? [{ id: "code" as const, label: t("vault.code") }] : [], ...shared ? [{ id: "links" as const, label: t("signOut.endLinks"), destructive: true }] : [], { id: "out", label: t("common.signOut"), destructive: true }, ...others ? [{ id: "all" as const, label: t("signOut.all"), destructive: true }] : []],
  });
  if (answer === "code") onSaveCode?.();
  else if (answer === "out") await accounts.signOut();
  else if (answer === "all") await accounts.signOut(true);
  else if (answer === "links") {
    try {
      await links?.endAll();
    } catch {
      return notify(t("share.endFailed"), "danger");
    }
    await accounts.signOut();
  }
}
