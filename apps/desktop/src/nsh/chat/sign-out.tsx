// Signing out: it takes everything of the account off this device, in the apps also the copies of other accounts' chats, so it says first what that costs.
import { signal, Text, token, View, type JSX, type ViewRef } from "nsh";
import { Checkbox } from "nsh/base";
import { Button, Icon, icons, type IconSource, Sheet } from "../ui";
import type { AccountStore } from "./account-store";
import { countText, t } from "./i18n";
import type { SharedLinks } from "./share/links";
import type { VaultStore } from "./vault-store";

/** Whether links may be active that could not be listed. Where the chats are closed, so is the list, and only the service can say whether it offers any. */
export const unsureOfLinks = async (links?: Pick<SharedLinks, "fresh">, vault?: Pick<VaultStore, "sharing">) =>
  !await links?.fresh() && (vault?.sharing() ?? Boolean(links));

interface Line {
  icon: IconSource;
  text: string;
  /** Something is lost for good. */
  grave?: boolean;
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
  /** How many other accounts have chats on this device, which stay unless they go too. */
  others: number;
}

/**
 * Nothing where there is nothing to ask: then the account is signed out already.
 * `unsent`: whether messages or drafts would be lost, as far as that is known.
 * `onSaveCode` shows the recovery code, where the chats are open and have none yet.
 */
export async function askSignOut({ accounts, vault, unsent, links, onSaveCode }: { accounts: AccountStore; vault?: VaultStore; unsent?: boolean; links?: SharedLinks; onSaveCode?: () => void }): Promise<Leaving | undefined> {
  // No chats of this account exist yet, or none that this device could keep.
  const isNew = vault?.state().state === "new";
  const others = await accounts.otherAccounts();
  if (isNew && !others) return void accounts.signOut();
  const way = vault?.wayBack() ?? "unknown";
  const lacksCode = way === "passkey" || way === "none";
  const unsure = await unsureOfLinks(links, vault);
  const deletions = await vault?.deletionsWaiting() ?? 0;
  const lines = isNew ? [] : [
    ...unsent === false ? [] : [{ icon: icons.pencil, text: t(unsent ? "signOut.unsent" : "signOut.maybeUnsent") }],
    ...vault?.onlyHere() ? [{ icon: icons.monitor, text: t("signOut.onlyHere") }] : [],
    ...deletions ? [{ icon: icons.trash, text: countText("signOut.deletions", deletions) }] : [],
    ...unsure ? [{ icon: icons.link, text: t("signOut.maybeLinks") }] : [],
    ...accounts.clearsAllCopies ? [{ icon: icons.users, text: t("signOut.others") }] : [],
    { icon: lacksCode ? icons.triangleAlert : icons.lock, text: t(`signOut.way.${way}`), grave: way === "none", onSaveCode: lacksCode ? onSaveCode : undefined },
  ];
  return { accounts, hasChats: !isNew, lines, others, links: { count: links?.active().length ?? 0, end: async () => links?.endAll() } };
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
        <Text class="text-sm leading-5 text-foreground">{props.label}</Text>
        <Text ref={about.set} class="text-sm leading-5 text-muted-foreground">{props.about}</Text>
      </View>
    </Checkbox>
  );
}

export function SignOutSheet(props: { leaving: Leaving; onClose: () => void }): JSX.Element {
  const { accounts, hasChats, lines, links, others } = props.leaving;
  const endLinks = signal(false);
  const everyone = signal(false);
  const ending = signal(false);
  const failed = signal(false);
  const close = () => { if (!ending()) props.onClose(); };
  const signOut = async () => {
    if (ending()) return;
    failed.set(false);
    ending.set(true);
    try {
      if (endLinks()) await links.end();
    } catch {
      failed.set(true);
      ending.set(false);
      return;
    }
    await accounts.signOut(everyone());
  };
  return (
    <Sheet open title={t("signOut.title")} onClose={close} problem={failed() ? t("share.endFailed") : undefined} footer={<>
      <Button label={t("common.cancel")} disabled={ending()} onPress={close} />
      <Button variant="danger" label={t("common.signOut")} loading={ending()} onPress={() => void signOut()} />
    </>}>
      <View class="gap-4">
        <If when={hasChats}><Text class="text-sm leading-5 text-foreground">{t("signOut.about")}</Text></If>
        <If when={lines.length}>
          <View class="gap-3">
            <Each of={lines}>
              {(line) => (
                <View class="flex-row items-start gap-3">
                  <View class="mt-0.5"><Icon source={line().icon} muted={!line().grave} color={line().grave ? token("destructive") : undefined} /></View>
                  <View class="min-w-0 flex-1 items-start gap-2">
                    <Text class={`text-sm leading-5 ${line().grave ? "text-destructive" : "text-foreground"}`}>{line().text}</Text>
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
