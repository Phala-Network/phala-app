// The chat on its own, with sample replies: every platform runs it without an account.
import { effect, mount, setColorScheme, signal, Storage, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Icon, icons, Menu, MenuItem, MenuSeparator, MenuText, toneColor } from "../../ui";
import { notify } from "../../ui/Notifications";
import { type Account, type AccountStore, createAccountStore } from "../account-store";
import { SignInPage } from "../Account";
import { ChatPage } from "../ChatPage";
import type { Appearance } from "../SettingsSheet";
import { createChatStore } from "../store";
import { clearDemo, type DemoState, GONE, mockAccounts, MODELS, sampleStorage } from "./mock";
import { sampleService, wait } from "./runs";
import { samples, suggestions } from "./samples";

const MODEL = "chat.model";
const APPEARANCE = "chat.appearance";
/** The chat this tab shows, for a reload. A new tab has none and opens a new chat. */
const SELECTED = "chat.selected";
const tab = typeof sessionStorage === "undefined" ? undefined : sessionStorage;

const STATES: readonly { state: DemoState; label: string }[] = [
  { state: "normal", label: "Everything works" },
  { state: "checking", label: "Hardware check is waiting" },
  { state: "checkFailed", label: "Hardware check fails" },
  { state: "unreachable", label: "Service does not answer" },
  { state: "offline", label: "Offline" },
  { state: "outOfCredit", label: "Out of credit" },
  { state: "nearlyFull", label: "Chat nearly full" },
  { state: "tooLong", label: "Chat too long" },
  { state: "modelGone", label: "Model unavailable" },
  { state: "unverified", label: "Reply not verified" },
  { state: "cutOff", label: "Reply cut off" },
  { state: "lost", label: "Connection lost" },
  { state: "loading", label: "Chats loading" },
  { state: "empty", label: "No chats yet" },
  { state: "long", label: "200 messages" },
];

/** These show in a reply, so choosing one asks a question. */
const IN_REPLY: readonly DemoState[] = ["outOfCredit", "nearlyFull", "tooLong", "unverified", "cutOff", "lost"];
/** These change what is stored, so the page starts over. */
const IN_STORAGE: readonly DemoState[] = ["loading", "empty", "long"];

function DemoMenu(props: { state?: DemoState; onChange?: (state: DemoState) => void; onSignOut?: () => void; onRestart?: () => void }) {
  return (
    <Menu align="end" trigger={
      <View role="button" focusable accessibilityLabel="Demo" hitSlop={8} class="h-7 shrink-0 flex-row items-center gap-1 rounded-full bg-warning/15 px-2.5 hover:bg-warning/25 focus-visible:ring-2 focus-visible:ring-ring">
        <Icon source={icons.flaskConical} size={12} color={toneColor("warning")} />
        <Text class="text-xs font-medium text-warning">Demo</Text>
      </View>
    }>
      <MenuText title="Demo with sample replies" detail="The account is made up. Nothing is sent; your demo chats stay on this device." />
      <If when={props.onChange}>
        <MenuSeparator />
        <Each of={STATES} key={({ state }) => state}>
          {(item) => <MenuItem label={item().label} checked={props.state === item().state} onSelect={() => props.onChange?.(item().state)} />}
        </Each>
        <MenuItem label="Signed out" checked={false} onSelect={() => props.onSignOut?.()} />
        <MenuSeparator />
        <MenuItem label="Start over" icon={icons.rotateCw} onSelect={() => props.onRestart?.()} />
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
  appearance: Appearance;
  onAppearance: (value: Appearance) => void;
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
    selected: tab?.getItem(SELECTED) ?? undefined,
    model: props.model,
    onModelChange: props.onModel,
    online: () => props.state !== "offline",
  });
  effect(() => {
    const { id, temporary, messages: { length } } = store.selected();
    if (store.history().state !== "ready") return;
    if (length && !temporary) tab?.setItem(SELECTED, id);
    else tab?.removeItem(SELECTED);
  });
  const restart = async () => {
    store.engine.removeAll();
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
      appearance={{ value: () => props.appearance, set: props.onAppearance }}
      sample="Demo: sample replies, nothing is sent"
      suggestions={suggestions}
      corner={<DemoMenu state={props.state} onChange={(state) => void show(state)} onSignOut={() => void props.accounts.signOut()} onRestart={() => void restart()} />}
    />
  );
}

function Pilot(props: { model: string; appearance: Appearance }) {
  const accounts = createAccountStore(mockAccounts(() => notify("Demo: this opens the billing page of your account.", "neutral")));
  const state = signal<DemoState>("normal");
  const model = signal(props.model);
  const appearance = signal(props.appearance);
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
            appearance={appearance()} onAppearance={(value) => { appearance.set(value); setColorScheme(value); void Storage.setItem(APPEARANCE, value); }} />
        )}
      </Each>
    </If>
  );
}

const [model, saved] = await Promise.all([Storage.getItem(MODEL), Storage.getItem(APPEARANCE)]);
const appearance: Appearance = saved === "light" || saved === "dark" ? saved : "system";
setColorScheme(appearance);
mount(() => <Window id="main">{() => <Pilot model={model ?? ""} appearance={appearance} />}</Window>);
