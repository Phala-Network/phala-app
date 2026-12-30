// Chat with the real service: sign in, open the chats, and talk.
import { signal, Storage, View } from "nsh";
import { type Account, type AccountService, createAccountStore, type AccountStore } from "./account-store";
import { SignInPage } from "./Account";
import { ChatPage } from "./ChatPage";
import type { AppearanceSetting } from "./SettingsSheet";
import type { ServicePlatform } from "./service/channel";
import { type ChatHost, createChatStore } from "./store";
import { lastSelected, rememberSelected } from "./tab";
import { type ChatSession, createVaultStore, type Passkeys, type VaultDevice, type VaultStore } from "./vault-store";
import { VaultPage } from "./VaultPage";

const MODEL = "chat.model";

/** What one platform brings, and where the service is. */
export interface ChatSetup {
  address: string;
  accounts: AccountService;
  platform: ServicePlatform;
  device: VaultDevice;
  passkeys?: Passkeys;
  host: ChatHost;
}

interface Shown {
  setup: ChatSetup;
  appearance: AppearanceSetting;
  active?: () => boolean;
  show?: () => void;
}

function OpenChat(props: Shown & { accounts: AccountStore; account: Account; vaultStore: VaultStore; session: ChatSession; model: string }) {
  const { vault, transport, storage } = props.session;
  const store = createChatStore({
    account: vault, transport, storage, device: Storage, host: props.setup.host, selected: lastSelected(),
    model: props.model, onModelChange: (id) => void Storage.setItem(MODEL, id),
  });
  rememberSelected(store);
  return <ChatPage store={store} accounts={props.accounts} account={props.account} vault={props.vaultStore} appearance={props.appearance} active={props.active} show={props.show} />;
}

function Unlocked(props: Shown & { accounts: AccountStore; account: Account; model: string }) {
  const { setup, account, accounts } = props;
  const vault = createVaultStore({
    account: account.id, name: account.email ?? account.name, address: setup.address, platform: setup.platform, device: setup.device, passkeys: setup.passkeys,
  });
  const session = () => {
    const state = vault.state();
    return state.state === "open" && !state.canAddPasskey ? state.session : undefined;
  };
  return (
    <If when={session()} else={<VaultPage vault={vault} accounts={accounts} saveFile={setup.host.saveFile} />}>
      <Each of={[session()!]}>{(open) => <OpenChat {...props} vaultStore={vault} session={open()} />}</Each>
    </If>
  );
}

export function Chat(props: Shown) {
  const accounts = createAccountStore(props.setup.accounts);
  const model = signal<string | undefined>(undefined);
  void Storage.getItem(MODEL).catch(() => null).then((saved) => model.set(saved ?? ""));
  const ready = () => !accounts.loading() && model() !== undefined;
  return (
    <If when={ready()} else={<View class="flex-1 bg-background" />}>
      <Each of={[accounts.account()]} key={(account) => account?.id ?? ""}>
        {(account) => (
          <If when={account()} else={<SignInPage account={accounts} />}>
            {(signedIn) => <Unlocked {...props} accounts={accounts} account={signedIn()} model={model()!} />}
          </If>
        )}
      </Each>
    </If>
  );
}
