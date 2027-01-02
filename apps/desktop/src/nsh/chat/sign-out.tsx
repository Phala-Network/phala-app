// Signing out: it takes everything of the account off this device, in the apps also the copies of other accounts' chats, so it says first what that costs.
import { cleanup, signal, Text, token, View, type JSX, type ViewRef } from "nsh";
import { Checkbox } from "nsh/base";
import { Button, Icon, icons, type IconSource, Sheet, toneColor } from "../ui";
import { canAsk, choose } from "../ui/alert";
import { notify } from "../ui/Notifications";
import { type SharedLinks, tellStillOn } from "./share/links";
import type { AccountStore } from "./account-store";
import { countText, t } from "./i18n";
import type { VaultStore } from "./vault-store";

/** Whether links may be active that could not be listed. Where the chats are closed, so is the list, and only the service can say whether it offers any. */
export const unsureOfLinks = async (links?: Pick<SharedLinks, "fresh">, vault?: Pick<VaultStore, "sharing">) =>
  !await links?.fresh() && (vault?.sharing() ?? Boolean(links));

interface Line {
  icon: IconSource;
  text: string;
  /** `danger`: something is lost for good. */
  tone?: "warning" | "danger";
  /** Shows the recovery code, which would help. */
  onSaveCode?: () => void;
}

/** What signing out does here, as it was when the user asked for it. */
export interface Leaving {
  accounts: AccountStore;
  /** The account has chats, which this device forgets. */
  hasChats: boolean;
  lines: readonly Line[];
  /** The copies of chats that others can open, which stay unless they are ended. */
  links: { count: number; end: () => Promise<void> };
  /** They are to be turned off, as was chosen before. */
  endLinks?: boolean;
  /** How many other accounts have chats on this device, which stay unless they go too. */
  others: number;
}

/**
 * Asks in the system's own alert, where it has one and there is nothing to tick, as an alert cannot hold that.
 * Else returns what `SignOutSheet` asks. Nothing where that is not needed any more.
 * `unsent`: whether messages or drafts would be lost, as far as that is known.
 * `onSaveCode` shows the recovery code, where the chats are open and have none yet.
 */
export async function askSignOut({ accounts, vault, unsent, copies, links, onSaveCode }: { accounts: AccountStore; vault?: VaultStore; unsent?: boolean; /** What is said of copies of changed files. */ copies?: string | false; links?: SharedLinks; onSaveCode?: () => void }): Promise<Leaving | undefined> {
  // No chats of this account exist yet, or none that this device could keep.
  const isNew = vault?.state().state === "new";
  const others = await accounts.otherAccounts();
  if (isNew && !others) return void accounts.signOut();
  const way = vault?.wayBack() ?? "unknown";
  const lacksCode = way === "passkey" || way === "none";
  const unsure = await unsureOfLinks(links, vault);
  const deletions = await vault?.deletionsWaiting() ?? 0;
  const lines: readonly Line[] = isNew ? [] : [
    ...unsent === false ? [] : [{ icon: icons.pencil, text: t(unsent ? "signOut.unsent" : "signOut.maybeUnsent") }],
    ...vault?.onlyHere() ? [{ icon: icons.monitor, text: t("signOut.onlyHere") }] : [],
    ...copies ? [{ icon: icons.folder, text: copies }] : [],
    ...deletions ? [{ icon: icons.trash, text: countText("signOut.deletions", deletions) }] : [],
    ...unsure ? [{ icon: icons.link, text: t("signOut.maybeLinks") }] : [],
    ...accounts.clearsAllCopies ? [{ icon: icons.users, text: t("signOut.others") }] : [],
    { icon: lacksCode ? icons.triangleAlert : icons.lock, text: t(`signOut.way.${way}`), tone: way === "none" ? "danger" : lacksCode ? "warning" : undefined, onSaveCode: lacksCode ? onSaveCode : undefined },
  ];
  const count = links?.active().length ?? 0;
  if (canAsk && !count && !others) {
    const answer = await choose({
      title: t("signOut.title"), description: [t("signOut.about"), ...lines.map(({ text }) => text)].join("\n\n"), cancel: t("common.cancel"),
      answers: [...lacksCode && onSaveCode ? [{ id: "code" as const, label: t("signOut.saveCode") }] : [], { id: "out", label: t("common.signOut"), destructive: true }],
    });
    if (answer === "code") onSaveCode?.();
    else if (answer === "out") await accounts.signOut();
    return;
  }
  return { accounts, hasChats: !isNew, lines, others, links: { count, end: async () => links?.endAll() } };
}

/** Asks in the page of the chats that are open now, with what is true by then. */
export const askingAgain: { ask?: () => void } = {};

/** The links of `account` stay on, and so does its sign-in. Trying again is only for that account, and needs its chats open. */
function tellNotSignedOut(accounts: AccountStore, account: string | undefined, text = t("signOut.linksOn")) {
  if (accounts.account()?.id !== account) return void notify(t("share.linksOn"), "danger");
  notify(text, "danger", { label: t("common.tryAgain"), onPress: () => {
    if (askingAgain.ask && accounts.account()?.id === account) askingAgain.ask();
    else tellNotSignedOut(accounts, account, t("vault.locked"));
  } });
}

/** What else can go with the sign-in. `about` says what that means, or what it means that it stays. */
function Option(props: { label: string; about: string; checked: boolean; disabled: boolean; onChange: (checked: boolean) => void }): JSX.Element {
  const about = signal<ViewRef | undefined>(undefined);
  return (
    <Checkbox checked={props.checked} disabled={props.disabled} onChange={({ checked }) => props.onChange(checked)} accessibilityLabel={props.label} accessibilityDescribedBy={about()}
      class="-mx-2 flex-row items-start gap-3 rounded-(--radius-control) px-2 py-1.5 pointer-coarse:py-2.5 focus-visible:ring-2 focus-visible:ring-ring"
      indicatorClass="mt-0.5 size-4 shrink-0 items-center justify-center rounded border border-muted-foreground checked:border-signal checked:bg-signal"
      indicator={<If when={props.checked}><Icon source={icons.check} size={12} color={token("brand-foreground")} /></If>}>
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class="text-sm text-foreground">{props.label}</Text>
        <Text ref={about.set} class="text-sm text-muted-foreground">{props.about}</Text>
      </View>
    </Checkbox>
  );
}

export function SignOutSheet(props: { leaving: Leaving; onClose: () => void }): JSX.Element {
  const { accounts, hasChats, lines, links, others } = props.leaving;
  const endLinks = signal(props.leaving.endLinks ?? false);
  const everyone = signal(false);
  const ending = signal(false);
  const failed = signal(false);
  const asked = accounts.account()?.id;
  /** Whoever closes it while the links are being turned off is not signed out after that. With the whole window it goes on. */
  let stopped = false;
  const close = () => { stopped = true; props.onClose(); };
  let gone = false;
  cleanup(() => { gone = true; });
  const signOut = async () => {
    if (ending()) return;
    failed.set(false);
    ending.set(true);
    try {
      if (endLinks()) await links.end();
    } catch {
      failed.set(true);
      ending.set(false);
      if (!gone) return;
      if (stopped && accounts.account()?.id === asked) tellStillOn(links.end, "share.linksOn");
      // Much may have been written since: nobody is signed out with the answers of then.
      else tellNotSignedOut(accounts, asked);
      return;
    }
    // Another account may have come meanwhile.
    if (!stopped && accounts.account()?.id === asked) await accounts.signOut(everyone());
  };
  return (
    <Sheet open tall title={t("signOut.title")} onClose={close} problem={failed() ? t("share.linksOn") : undefined} footer={<>
      <Button label={t("common.cancel")} onPress={close} />
      <Button variant="danger" label={t("common.signOut")} loading={ending()} onPress={() => void signOut()} />
    </>}>
      <View class="gap-4">
        <If when={hasChats}><Text class="text-sm text-foreground">{t("signOut.about")}</Text></If>
        <If when={lines.length}>
          <View class="gap-3">
            <Each of={lines}>
              {(line) => (
                <View class="flex-row items-start gap-3">
                  <View class="mt-0.5"><Icon source={line().icon} color={toneColor(line().tone ?? "neutral")} /></View>
                  <View class="min-w-0 flex-1 items-start gap-2">
                    <Text class={`text-sm ${line().tone === "danger" ? "text-destructive" : "text-foreground"}`}>{line().text}</Text>
                    <If when={line().onSaveCode}>{(save) => <Button label={t("signOut.saveCode")} disabled={ending()} onPress={() => { props.onClose(); save()(); }} />}</If>
                  </View>
                </View>
              )}
            </Each>
          </View>
        </If>
        <If when={links.count || others}>
          <View class="gap-1 border-t border-border pt-3">
            <If when={links.count}><Option label={countText("signOut.endLinks", links.count)} about={t("signOut.linksStay")} checked={endLinks()} disabled={ending()} onChange={endLinks.set} /></If>
            <If when={others}><Option label={countText("signOut.all", others)} about={t(everyone() ? "signOut.allGo" : "signOut.allStay")} checked={everyone()} disabled={ending()} onChange={everyone.set} /></If>
          </View>
        </If>
      </View>
    </Sheet>
  );
}
