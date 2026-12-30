// Chat with a made-up account and sample replies, for previews without the service.
import { effect, signal, Storage, Text, View } from "nsh";
import { Icon, icons, Menu, MenuItem, MenuSeparator, MenuText, toneColor } from "../../ui";
import { notify } from "../../ui/Notifications";
import { type Account, type AccountStore, createAccountStore } from "../account-store";
import { SignInPage } from "../Account";
import { ChatPage } from "../ChatPage";
import { t } from "../i18n";
import type { AppearanceSetting } from "../SettingsSheet";
import { type ChatHost, createChatStore } from "../store";
import { clearDemo, type DemoState, GONE, mockAccounts, MODELS, sampleStorage } from "./mock";
import { sampleService, wait } from "./runs";
import { samples, suggestions } from "./samples";

const MODEL = "chat.model";
/** The chat shown last, for a tab that reloads and an app that is unlocked. A new tab or start opens a new chat. */
const SELECTED = "chat.selected";
const shown = new Map<string, string>();
const tab = typeof sessionStorage !== "undefined" ? sessionStorage : {
  getItem: (key: string) => shown.get(key), setItem: (key: string, id: string) => void shown.set(key, id), removeItem: (key: string) => void shown.delete(key),
};

const STATES: readonly DemoState[] = [
  "normal", "checking", "checkFailed", "unreachable", "offline", "outOfCredit", "nearlyFull", "tooLong",
  "modelGone", "unverified", "cutOff", "lost", "loading", "empty", "long",
];

/** These show in a reply, so choosing one asks a question. */
const IN_REPLY: readonly DemoState[] = ["outOfCredit", "nearlyFull", "tooLong", "unverified", "cutOff", "lost"];
/** These change what is stored, so the page starts over. */
const IN_STORAGE: readonly DemoState[] = ["loading", "empty", "long"];

function DemoMenu(props: { state?: DemoState; onChange?: (state: DemoState) => void; onSignOut?: () => void; onRestart?: () => void }) {
  return (
    <Menu align="end" trigger={
      <View role="button" focusable accessibilityLabel={t("demo.label")} hitSlop={8} class="h-7 shrink-0 flex-row items-center gap-1 rounded-full bg-warning/15 px-2.5 hover:bg-warning/25 focus-visible:ring-2 focus-visible:ring-ring">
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
  host: ChatHost;
}) {
  const storage = sampleStorage(props.account, props.state, Storage, Date.now());
  const store = createChatStore({
    account: props.account.id,
    device: Storage,
    transport: sampleService({
      state: () => props.state, storage: Storage, chats: storage,
      models: () => MODELS.filter(({ id }) => props.state !== "modelGone" || id !== GONE),
    }),
    storage,
    selected: tab.getItem(SELECTED) ?? undefined,
    model: props.model,
    onModelChange: props.onModel,
    online: () => props.state !== "offline",
    host: props.host,
  });
  effect(() => {
    const { id, temporary, messages: { length } } = store.selected();
    if (store.history().state !== "ready") return;
    if (length && !temporary) tab.setItem(SELECTED, id);
    else tab.removeItem(SELECTED);
  });
  const restart = async () => {
    store.removeAll();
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
      store.engine.create();
      store.engine.send({ text: samples.quadratic.prompt }, store.model());
    } else if (state === "modelGone") store.engine.select("sample-kyoto");
  };
  return (
    <ChatPage
      store={store}
      accounts={props.accounts}
      account={props.account}
      appearance={props.appearance}
      active={props.active}
      sample={t("demo.sample")}
      suggestions={suggestions}
      corner={<DemoMenu state={props.state} onChange={(state) => void show(state)} onSignOut={() => void props.accounts.signOut()} onRestart={() => void restart()} />}
    />
  );
}

/** What this device remembers of the demo. */
export const readChoices = async () => ({ model: await Storage.getItem(MODEL) ?? "" });

export function ChatDemo(props: { model: string; appearance: AppearanceSetting; active?: () => boolean; host: ChatHost }) {
  const accounts = createAccountStore(mockAccounts(() => notify(t("demo.billing"), "neutral")));
  const state = signal<DemoState>("normal");
  const model = signal(props.model);
  /** Counts the times the stored chats were replaced. */
  const round = signal(0);
  return (
    <If when={accounts.account()} else={<If when={!accounts.loading()} else={<View class="flex-1 bg-background" />}><SignInPage account={accounts} corner={<DemoMenu />} /></If>}>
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
            appearance={props.appearance} active={props.active} host={props.host} />
        )}
      </Each>
    </If>
  );
}
