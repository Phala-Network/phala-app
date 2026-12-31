// Chat with a made-up account and sample replies, for previews without the service.
import { signal, Storage, Text, View } from "nsh";
import { Icon, icons, Menu, MenuItem, MenuSeparator, MenuText, toneColor } from "../../ui";
import { notify } from "../../ui/Notifications";
import { followAddress } from "../address";
import { type Account, type AccountStore, createAccountStore } from "../account-store";
import { SignInPage } from "../Account";
import { ChatPage } from "../ChatPage";
import { t } from "../i18n";
import { downloadFile } from "../save-file";
import type { AppearanceSetting } from "../SettingsSheet";
import { type ChatHost, createChatStore } from "../store";
import { askedChat, lastSelected, rememberSelected } from "../tab";
import { VaultPage } from "../VaultPage";
import { clearDemo, type DemoState, failing, GONE, mockAccounts, MODELS, sampleShares, sampleStorage } from "./mock";
import { sampleService, wait } from "./runs";
import { samples } from "./samples";
import { type SampleVaultState, sampleVault } from "./vault";

const MODEL = "chat.model";
/** The sample chat with enough questions to summarise. */
const LONG = "sample-house";

const STATES: readonly DemoState[] = [
  "normal", "checking", "checkFailed", "unreachable", "offline", "outOfCredit", "summarised", "tooLong",
  "modelGone", "unverified", "cutOff", "lost", "computerBusy", "computerLost", "filesUnsaved", "loading", "empty", "long", "unread", "unsaved",
];

const VAULT_STATES: readonly SampleVaultState[] = ["new", "locked", "failed", "tampered", "stopped"];

/** These show in a reply, so choosing one asks a question. */
const IN_REPLY: readonly DemoState[] = ["outOfCredit", "summarised", "tooLong", "unverified", "cutOff", "lost"];
/** These change what is stored, so the page starts over. */
const IN_STORAGE: readonly DemoState[] = ["loading", "empty", "long", "unread"];

function DemoMenu(props: { state?: DemoState; onChange?: (state: DemoState) => void; onVault?: (state: SampleVaultState) => void; onSignOut?: () => void; onRestart?: () => void }) {
  return (
    <Menu align="end" trigger={
      <View role="button" focusable accessibilityLabel={t("demo.label")} hitSlop={8} class="h-7 shrink-0 flex-row items-center gap-1 rounded-(--radius-control) bg-warning/15 px-2.5 hover:bg-warning/25 focus-visible:ring-2 focus-visible:ring-ring">
        <Icon source={icons.flaskConical} size={12} color={toneColor("warning")} />
        <Text class="text-xs font-medium text-warning">{t("demo.label")}</Text>
      </View>
    }>
      <MenuText title={t("demo.title")} detail={t("demo.about")} />
      <If when={props.onChange}>
        <MenuSeparator />
        <Each of={STATES} >
          {(state) => <MenuItem label={t(`demo.state.${state()}`)} checked={props.state === state()} onSelect={() => props.onChange?.(state())} />}
        </Each>
        <MenuSeparator />
        <Each of={VAULT_STATES}>{(state) => <MenuItem label={t(`demo.vault.${state()}`)} checked={false} onSelect={() => props.onVault?.(state())} />}</Each>
        <MenuItem label={t("demo.signedOut")} checked={false} onSelect={() => props.onSignOut?.()} />
        <MenuSeparator />
        <MenuItem label={t("demo.restart")} icon={icons.rotateCw} onSelect={() => props.onRestart?.()} />
      </If>
    </Menu>
  );
}

function Chat(props: {
  accounts: AccountStore;
  account: Account;
  state: DemoState;
  onState: (state: DemoState) => void;
  onRestart: () => void;
  model: string;
  onModel: (id: string) => void;
  appearance: AppearanceSetting;
  active?: () => boolean;
  show?: () => void;
  host: ChatHost;
}) {
  const stored = sampleStorage(props.account, props.state, Storage, Date.now());
  /** Fails while the state says so, else does what it should. */
  const kept = <A extends unknown[], R>(write: (...args: A) => Promise<R>) => (...args: A): Promise<R> => props.state === "unsaved" ? failing() : write(...args);
  /** Whether what was deleted last waits for a connection. */
  let waits: "kept" | undefined;
  const storage = {
    ...stored, write: kept(stored.write), writeBlob: kept(stored.writeBlob),
    remove: async (...what: Parameters<typeof stored.remove>) => { await stored.remove(...what); waits = props.state === "offline" ? "kept" : undefined; },
    removing: async () => waits = props.state === "offline" ? waits : undefined,
  };
  const saveFile = props.host.saveFile ?? downloadFile;
  const transport = sampleService({
    state: () => props.state, storage: Storage, chats: storage,
    models: () => MODELS.filter(({ id }) => props.state !== "modelGone" || id !== GONE),
  });
  const asked = askedChat();
  const store = createChatStore({
    account: props.account.id,
    device: Storage,
    transport,
    storage,
    shares: sampleShares(() => props.state),
    selected: lastSelected(),
    model: props.model,
    onModelChange: props.onModel,
    online: () => props.state !== "offline",
    host: { ...props.host, saveFile: saveFile && kept(async (...file: Parameters<typeof saveFile>) => saveFile(...file)) },
  });
  rememberSelected(store);
  if (!props.active) followAddress(store, asked);
  const vault = sampleVault({ vault: props.account.id, transport, storage });
  const open = () => {
    const state = vault.state();
    return state.state === "open" && !state.canAddPasskey ? state.session : undefined;
  };
  const restart = async () => {
    await store.removeAll();
    await store.engine.saved();
    await clearDemo(Storage);
    props.onRestart();
  };
  const show = async (state: DemoState) => {
    props.onState(state);
    if (IN_STORAGE.includes(state)) return;
    await store.connect();
    if (IN_REPLY.includes(state)) {
      // Coming from "Offline", the page checks the hardware by itself as well.
      while (store.channel().state === "verifying") await wait(50, new AbortController().signal);
      if (state === "summarised" || state === "tooLong") {
        store.engine.select(LONG);
        await store.engine.readAll([LONG]);
      } else store.engine.create();
      store.engine.send({ text: samples.quadratic.prompt }, store.model());
    } else if (state === "modelGone") store.engine.select("sample-kyoto");
  };
  const corner = () => (
    <DemoMenu state={props.state} onChange={(state) => void show(state)} onVault={vault.show}
      onSignOut={() => void props.accounts.signOut()} onRestart={() => void restart()} />
  );
  return (
    <If when={open()} else={<VaultPage vault={vault} accounts={props.accounts} corner={corner()} />}>
      <Each of={[open()!]}>
        {() => (
          <ChatPage
            store={store}
            accounts={props.accounts}
            account={props.account}
            vault={vault}
            appearance={props.appearance}
            active={props.active}
            show={props.show}
            sample={t("demo.sample")}
            corner={corner()}
          />
        )}
      </Each>
    </If>
  );
}

/** What this device remembers of the demo. */
export const readChoices = async () => ({ model: await Storage.getItem(MODEL) ?? "" });

export function ChatDemo(props: { model: string; /** Whether somebody is signed in when it opens. */ signedIn?: boolean; appearance: AppearanceSetting; active?: () => boolean; show?: () => void; host: ChatHost }) {
  const accounts = createAccountStore(mockAccounts(() => notify(t("demo.billing"), "neutral"), props.signedIn), {
    async forget(account) {
      const drafts = await props.host.openDevice?.(account);
      for (const { chat } of await drafts?.heads() ?? []) await drafts?.remove(chat);
      await clearDemo(Storage);
    },
  });
  const state = signal<DemoState>("normal");
  const model = signal(props.model);
  /** Counts the times the stored chats were replaced. */
  const round = signal(0);
  return (
    <If when={!accounts.leaving() && accounts.account()} else={<If when={!accounts.loading() && !accounts.leaving()} else={<View class="flex-1 bg-background" />}><SignInPage account={accounts} corner={<DemoMenu />} /></If>}>
      <Each of={[`${accounts.account()?.id} ${round()}`]}>
        {() => (
          <Chat accounts={accounts} account={accounts.account()!} state={state()}
            onState={(next) => {
              const stored = IN_STORAGE.includes(next) || IN_STORAGE.includes(state());
              state.set(next);
              if (stored) round.set(round() + 1);
            }}
            onRestart={() => { state.set("normal"); round.set(round() + 1); }}
            model={model()} onModel={(id) => { model.set(id); void Storage.setItem(MODEL, id); }}
            appearance={props.appearance} active={props.active} show={props.show} host={props.host} />
        )}
      </Each>
    </If>
  );
}
