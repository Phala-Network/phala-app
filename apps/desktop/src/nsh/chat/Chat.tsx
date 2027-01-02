// Chat with the real service: sign in, open the chats, and talk.
import { cleanup, effect, signal, Storage, View } from "nsh";
import { SERVICE_PROVIDERS } from "../../shared/contracts";
import { notify } from "../ui/Notifications";
import { followAddress } from "./address";
import { type Account, type AccountService, createAccountStore, type AccountStore, type KeyLeft } from "./account-store";
import { SignInPage } from "./Account";
import { ChatPage } from "./ChatPage";
import { FOLDERS, STOPS } from "./engine/engine";
import { t } from "./i18n";
import { ChoosePayerSheet } from "./Payers";
import { CODE_OFFERED } from "./RecoveryCode";
import type { AppearanceSetting } from "./SettingsSheet";
import type { ServicePlatform } from "./service/channel";
import { endPush, keepPushFor, type Push } from "./push";
import { type ChatHost, createChatStore } from "./store";
import { askedChat, forgetSelected, lastSelected, rememberSelected } from "./tab";
import { type ChatSession, createVaultStore, type Passkeys, type VaultDevice, type VaultStore } from "./vault-store";
import { askLoss, VaultPage } from "./VaultPage";

const MODEL = "chat.model";

/** What the device notes about chats outside the account's own storage: ids alone. */
async function forgetNotes() {
  forgetSelected();
  for (const key of await Storage.keys()) if (key === CODE_OFFERED || key.startsWith(STOPS) || key.startsWith(FOLDERS)) await Storage.removeItem(key);
}

/** What one platform brings, and where the service is. */
interface ChatSetup {
  addresses: readonly string[];
  accounts: AccountService;
  platform: ServicePlatform;
  device: VaultDevice;
  passkeys?: Passkeys;
  host: Omit<ChatHost, "openDevice">;
}

interface Shown {
  setup: ChatSetup;
  appearance: AppearanceSetting;
  active?: () => boolean;
  show?: () => void;
}

function OpenChat(props: Shown & { onPush: (push?: Push) => void; accounts: AccountStore; account: Account; vaultStore: VaultStore; session: ChatSession; model: string }) {
  const { vault, transport, storage, shares } = props.session;
  const asked = askedChat();
  const store = createChatStore({
    account: vault, signedIn: props.account.id, transport, storage, shares, device: Storage, selected: lastSelected(),
    host: { ...props.setup.host, openDevice: (vault) => props.setup.device.openDrafts(props.account.id, vault), tabs: props.setup.device.tabsOf?.(props.account.id, vault) },
    model: props.model, onModelChange: (id) => void Storage.setItem(MODEL, id).catch(() => {}),
  });
  rememberSelected(store);
  props.onPush(store.push);
  cleanup(() => props.onPush());
  if (!props.active) followAddress(store, asked);
  return <ChatPage store={store} accounts={props.accounts} account={props.account} vault={props.vaultStore} appearance={props.appearance} active={props.active} show={props.show} />;
}

function Unlocked(props: Shown & { onPush: (push?: Push) => void; accounts: AccountStore; account: Account; model: string }) {
  const { setup, account, accounts } = props;
  const vault = createVaultStore({
    account: account.id, name: account.email ?? account.name, addresses: setup.addresses, platform: setup.platform, device: setup.device, passkeys: setup.passkeys, askLoss,
  });
  const session = () => {
    const state = vault.state();
    return state.state === "open" && !state.canAddPasskey ? state.session : undefined;
  };
  return (
    <If when={session()} else={<VaultPage vault={vault} accounts={accounts} saveFile={setup.host.saveFile} copySecret={setup.host.copySecret} />}>
      <Each of={[session()!]}>{(open) => <OpenChat {...props} vaultStore={vault} session={open()} />}</Each>
    </If>
  );
}

export function Chat(props: Shown) {
  const { device } = props.setup;
  const tellKeysLeft = (keys: readonly KeyLeft[]) => {
    const [key, ...others] = keys;
    if (!key) return;
    const places = keys.map(({ provider, account }) => account ? t("signOut.keyOf", { provider: SERVICE_PROVIDERS[provider].label, account }) : SERVICE_PROVIDERS[provider].label);
    notify(others.length ? t("signOut.keysLeft", { first: places.slice(0, -1).join(", "), last: places.at(-1)! }) : t("signOut.keyLeft", { provider: places[0]! }), "danger", {
      label: t("signOut.openKeys"),
      onPress: () => {
        void props.setup.accounts.openKeys(key.provider).catch(console.error);
        // Each has a page of its own.
        tellKeysLeft(others);
      },
    });
  };
  let openPush: Push | undefined;
  const accounts = createAccountStore(props.setup.accounts, {
    async forget(account, everyone) {
      await Promise.all([device.forget(account, everyone), forgetNotes()]);
    },
    // Without an open chat only the device can be told, which is enough.
    endNotices: () => openPush?.leave() ?? endPush(props.setup.host.push),
    clearsAllCopies: device.clearsAllCopies, otherAccounts: device.otherAccounts,
    onForgotten: device.onForgotten && ((notice) => device.onForgotten!((account) => { notice(account); forgetSelected(); })),
    onKeysLeft: tellKeysLeft,
    onAnswerLost: () => notify(t("signIn.answerLost"), "danger", {
      label: t("signOut.openKeys"), onPress: () => void props.setup.accounts.openKeys("phala").catch(console.error),
    }),
  });
  // Whoever comes next, or nobody, gets no notices of an account before.
  effect(() => { if (!accounts.loading()) void keepPushFor(props.setup.host.push, accounts.account()?.id).catch(console.error); });
  const model = signal<string | undefined>(undefined);
  void Storage.getItem(MODEL).catch(() => null).then((saved) => model.set(saved ?? ""));
  const ready = () => !accounts.loading() && !accounts.leaving() && model() !== undefined;
  return (
    <>
      <If when={ready()} else={<View class="flex-1 bg-background" />}>
        <Each of={[accounts.account()]} key={(account) => account?.id ?? ""}>
          {(account) => (
            <If when={account()} else={<SignInPage account={accounts} />}>
              {(signedIn) => <Unlocked {...props} accounts={accounts} account={signedIn()} model={model()!} onPush={(push) => { openPush = push; }} />}
            </If>
          )}
        </Each>
      </If>
      <ChoosePayerSheet store={accounts} />
    </>
  );
}
