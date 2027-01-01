// The signed-out page, and the account at the foot of the conversations.
import { cleanup, fontScale, type JSX, signal, Text, View } from "nsh";
import { Avatar } from "nsh/base";
import { SERVICE_PROVIDERS } from "../../shared/contracts";
import { ActionMenu, BrandMark, Button, Icon, icons, LIT_PLACE, providerMark, Sheet } from "../ui";
import { type Account, type AccountProvider, type AccountStore, payerOf } from "./account-store";
import { planOrPlace, whatIsLeft } from "./account-usage";
import { t } from "./i18n";
import { PayerSheet } from "./Payers";
import { SignInCode } from "./SignInCode";
import { StartPage, Step } from "./StartPage";
import { Around } from "./surround";

const PROVIDERS: readonly AccountProvider[] = ["phala", "redpill"];
const labelOf = (provider: AccountProvider) => SERVICE_PROVIDERS[provider].label;

export function SignInPage(props: { account: AccountStore; corner?: JSX.Element }) {
  const around = Around();
  if (around) cleanup(around.signIn());
  return (
    <StartPage corner={props.corner}>
      <Step icon={icons.lock} title={t("signIn.title")} text={t("page.welcomeAbout")}>
        <SignInChoices account={props.account} />
        <Text class="text-pretty pt-1 text-center text-sm leading-5 text-muted-foreground">{t("signIn.choose")}</Text>
      </Step>
    </StartPage>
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
            <SignInCode account={account} />
            <Button label={t("common.cancel")} onPress={account.cancel} />
          </View>
        )}
      </If>
      <If when={account.ending()}><Text role="status" class="text-center text-sm text-muted-foreground">{t("signIn.ending")}</Text></If>
      <If when={account.error()}>{(error) => <Text role="alert" class="text-center text-sm text-destructive">{t(error())}</Text>}</If>
    </View>
  );
}

/** Signs in again, or to another account. The one in use stays until that is done. */
export function SignInSheet(props: { account: AccountStore; title: string; description: string; onClose: () => void }) {
  const close = () => { props.account.cancel(); props.onClose(); };
  return (
    <Sheet open title={props.title} description={props.description} onClose={close} footer={<Button label={t("common.cancel")} onPress={close} />}>
      <SignInChoices account={props.account} onDone={props.onClose} />
    </Sheet>
  );
}

export function AccountAvatar(props: { account: Account; small?: boolean }) {
  // Grows with the initials.
  const size = () => (props.small ? 24 : 32) * Math.min(2, fontScale());
  return <Avatar name={props.account.name} accessibilityLabel="" class="shrink-0 rounded-full" style={{ width: size(), height: size() }}
    fallbackClass={`items-center justify-center rounded-full font-medium text-muted-foreground ${props.small ? "bg-accent-active pt-0.5 text-[10px] leading-4" : "bg-muted text-xs"}`} />;
}

export function AccountMenu(props: { store: AccountStore; account: Account; onSettings: () => void; onSignOut: () => void; onShortcuts?: () => void }) {
  const { store } = props;
  const switching = signal(false);
  const paying = signal(false);
  const payer = () => payerOf(props.account);
  const paidBy = () => planOrPlace(payer());
  const around = Around();
  const sections = () => [
    { title: props.account.email ?? labelOf(props.account.provider), actions: [] },
    { actions: [
      ...(around ? [{ label: t("common.usage"), value: whatIsLeft(payer()), icon: icons.chartNoAxesColumn, onSelect: around.onUsage }] : []),
      ...(payer().withoutBilling ? [] : [{ label: t("common.billing"), value: around ? undefined : whatIsLeft(payer()), icon: icons.creditCard, symbol: "creditcard", onSelect: () => void store.openBilling() }]),
      ...(store.severalPayers ? [{ label: t("payer.title"), value: payer().workspace, icon: icons.wallet, symbol: "wallet.pass", onSelect: () => paying.set(true) }] : []),
      { label: t("common.settings"), icon: icons.settings, symbol: "gearshape", onSelect: props.onSettings },
      ...(props.onShortcuts ? [{ label: t("keys.title"), icon: icons.keyboard, onSelect: props.onShortcuts }] : []),
      { label: t("account.switch"), icon: icons.users, symbol: "person.2", onSelect: () => switching.set(true) },
    ] },
    { actions: [
      { label: t("common.signOut"), icon: icons.logOut, symbol: "rectangle.portrait.and.arrow.right", onSelect: props.onSignOut },
    ] },
  ];
  return (
    <View class="border-t border-border px-2 py-1">
      <ActionMenu placement="top" label={t("account.label", { name: [props.account.name, ...new Set([paidBy(), payer().workspace])].filter(Boolean).join(", ") })} sections={sections()}
        class={`min-h-(--height-nav) pointer-coarse:min-h-(--touch) w-full flex-row items-center gap-1.5 rounded-(--radius-nav) px-2 ${LIT_PLACE} focus-visible:ring-2 focus-visible:ring-ring aria-expanded:bg-muted`}>
        <AccountAvatar small account={props.account} />
        <View class="min-w-0 shrink flex-row items-center gap-1">
          <Text class="min-w-0 shrink truncate text-sm font-medium text-foreground">{props.account.name}</Text>
          <If when={paidBy()}>{(name) => <Text class="max-w-[60%] shrink-0 truncate text-sm text-muted-foreground">{props.account.name ? `· ${name()}` : name()}</Text>}</If>
        </View>
        <Icon source={icons.chevronDown} size={12} muted />
      </ActionMenu>
      <If when={paying()}><PayerSheet store={store} account={props.account} onClose={() => paying.set(false)} /></If>
      <If when={switching()}><SignInSheet account={store} title={t("account.switch")} description={t("account.switchAbout")} onClose={() => switching.set(false)} /></If>
    </View>
  );
}
