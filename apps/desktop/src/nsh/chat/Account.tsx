// The signed-out page, and the account at the foot of the conversations.
import { Scroll, signal, Text, View, type JSX } from "nsh";
import { Avatar } from "nsh/base";
import { SERVICE_PROVIDERS } from "../../shared/contracts";
import { BrandMark, Button, Icon, icons, Menu, MenuItem, MenuSeparator, MenuText, providerMark, Sheet } from "../ui";
import { type Account, type AccountProvider, type AccountStore, allowance, workspaceName } from "./account-store";
import { t } from "./i18n";

const PROVIDERS: readonly AccountProvider[] = ["phala", "redpill"];
const labelOf = (provider: AccountProvider) => SERVICE_PROVIDERS[provider].label;

export function SignInPage(props: { account: AccountStore; corner?: JSX.Element }) {
  return (
    <View class="flex-1 bg-background pt-[env(safe-area-inset-top)]">
      <View class="h-12 flex-row items-center justify-end px-2">{props.corner}</View>
      <Scroll class="min-h-0 flex-1" contentClass="min-h-full justify-center">
        <View class="w-full max-w-sm items-center gap-6 self-center px-4 pb-16 pt-4">
          <View class="size-12 items-center justify-center rounded-full bg-muted"><Icon source={icons.lock} size={22} /></View>
          <View class="items-center gap-2">
            <Text role="header" class="text-center text-xl font-semibold text-foreground">{t("signIn.title")}</Text>
            <Text class="text-pretty text-center text-sm leading-5 text-muted-foreground">{t("page.welcomeAbout")}</Text>
          </View>
          <View class="w-full"><SignInChoices account={props.account} /></View>
        </View>
      </Scroll>
    </View>
  );
}

function SignInChoices(props: { account: AccountStore; onDone?: () => void }) {
  const { account } = props;
  const signIn = async (provider: AccountProvider) => { if (await account.signIn(provider)) props.onDone?.(); };
  return (
    <View class="gap-3">
      <If when={account.waiting()} else={
        <Each of={PROVIDERS}>
          {(provider) => <Button size="md" label={t("signIn.continueWith", { provider: labelOf(provider()) })} mark={providerMark(provider())} disabled={account.loading()} onPress={() => void signIn(provider())} />}
        </Each>
      }>
        {(provider) => (
          <View role="status" class="items-center gap-3 rounded-(--radius-group) border border-border px-4 py-5">
            <View class="flex-row items-center gap-2">
              <If when={providerMark(provider())}>{(mark) => <BrandMark source={mark()} />}</If>
              <Text class="text-sm font-medium text-foreground">{t("signIn.browser")}</Text>
            </View>
            <Text class="text-center text-sm text-muted-foreground">{t("signIn.finish", { provider: labelOf(provider()) })}</Text>
            <Button label={t("signIn.cancel")} onPress={account.cancel} />
          </View>
        )}
      </If>
      <If when={account.error()}>{(error) => <Text role="alert" class="text-center text-sm text-destructive">{t(error())}</Text>}</If>
    </View>
  );
}

/** Signs in to another account. The one in use stays until that is done. */
export function SwitchAccountSheet(props: { account: AccountStore; onClose: () => void }) {
  const close = () => { props.account.cancel(); props.onClose(); };
  return (
    <Sheet open title={t("account.switch")} description={t("account.switchAbout")} onClose={close} footer={<Button label={t("common.cancel")} onPress={close} />}>
      <SignInChoices account={props.account} onDone={props.onClose} />
    </Sheet>
  );
}

export function AccountAvatar(props: { account: Account }) {
  return <Avatar name={props.account.name} accessibilityLabel="" class="size-8 shrink-0 rounded-full"
    fallbackClass="items-center justify-center rounded-full bg-muted text-xs font-medium text-muted-foreground" />;
}

export function AccountMenu(props: { store: AccountStore; account: Account; onSettings: () => void; onShortcuts?: () => void }) {
  const { store } = props;
  const switching = signal(false);
  return (
    <View class="border-t border-border p-2">
      <Menu placement="top" trigger={
        <View role="button" focusable accessibilityLabel={t("account.label", { name: props.account.name })}
          class="h-12 flex-row items-center gap-2.5 rounded-(--radius-nav) px-2 hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring aria-expanded:bg-muted">
          <AccountAvatar account={props.account} />
          <View class="min-w-0 flex-1">
            <Text class="truncate text-sm font-medium text-foreground">{props.account.name}</Text>
            <Text class="truncate text-xs text-muted-foreground">{workspaceName(props.account)}</Text>
          </View>
          <Icon source={icons.chevronsUpDown} muted />
        </View>
      }>
        <MenuText title={props.account.email ?? labelOf(props.account.provider)} detail={allowance(props.account)} />
        <MenuSeparator />
        <MenuText title={t("account.workspace")} />
        <Each of={props.account.workspaces} key={({ id }) => id}>
          {(workspace) => <MenuItem label={workspace().name} checked={workspace().id === props.account.workspaceId} onSelect={() => void store.useWorkspace(workspace().id)} />}
        </Each>
        <MenuSeparator />
        <MenuItem label={t("common.settings")} icon={icons.settings} onSelect={props.onSettings} />
        <If when={props.onShortcuts}>{(show) => <MenuItem label={t("keys.title")} icon={icons.keyboard} onSelect={() => show()()} />}</If>
        <MenuItem label={t("common.billing")} icon={icons.creditCard} onSelect={() => void store.openBilling()} />
        <MenuItem label={t("account.switch")} icon={icons.users} onSelect={() => switching.set(true)} />
        <MenuItem label={t("common.signOut")} icon={icons.logOut} onSelect={() => void store.signOut()} />
      </Menu>
      <If when={switching()}><SwitchAccountSheet account={store} onClose={() => switching.set(false)} /></If>
    </View>
  );
}
