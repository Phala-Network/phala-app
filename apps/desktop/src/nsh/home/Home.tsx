// The app with Chat: one sidebar, with Protection and its pages above the chats, and a new chat as the home.
// All that is particular to this arrangement is in this file.
import { cleanup, effect, linkedSignal, platform, signal, Text, untracked, View, windowSize, type JSX } from "nsh";
import { Sheet } from "nsh/base";
import { Bar, BarTitle, SidebarTop } from "../chat/ChatLayout";
import { Entry } from "../chat/ConversationList";
import { CHAT_PANES } from "../chat/SettingsSheet";
import { type AppPage, Around, type Surround } from "../chat/surround";
import { Agents } from "../Agents";
import { Models } from "../Models";
import { Overview } from "../Overview";
import { PageContent, pageInset } from "../pages/PageContent";
import { ProtectionStatus, ProtectionSwitch, protectionTone } from "../pages/protection";
import { capabilities, chatProvider, lastPage, navigate, page, protectionPages, setSettingsWindow, settingsListed, settingsPane, titleOf, type Page } from "../session";
import { RestartButton } from "../settings/Updates";
import type { HomeProps } from "../shell";
import { FoldButton, Hint, Icon, IconButton, icons, pressRow, RowControl, TONE_TEXT, toneColor } from "../ui";
import { windowMaterial } from "../ui/platform";
import { PageSheets } from "../ui/Sheet";
import { Usage, usageSelection } from "../Usage";
import { t as chatText } from "../chat/i18n";
import { Layer } from "../ui/Layer";
import { t } from "../i18n";
import { openSettings, SettingsHeading, SettingsPanes } from "./Settings";
import { needsAttention, protectionState, protectionWord, usesProxy } from "./state";

/** As wide as the chat page draws it. */
const SIDEBAR = 256;
/** The window of the app is never narrower, but its previews are. */
const sidebar = () => windowSize().width >= 720 ? SIDEBAR : 0;

export function Home(props: HomeProps & { /** In previews, in each header, or below it where that is narrow, and under Protection beside Chat. */ corner?: () => JSX.Element }) {
  /** The chat page, once somebody is signed in and the chats are open. It brings the sidebar. */
  const chat = signal<Parameters<Surround["opened"]>[0] | undefined>(undefined);
  effect(() => chatProvider.set(chat()?.provider));
  /** Who comes from the app without Chat finds Protection first, not a sign-in page. It holds until they choose a page. */
  const signIn = signal(false);
  effect(() => { if (signIn() && !lastPage.value() && page() === "chat" && usesProxy()) untracked(() => navigate("overview")); });

  /** At the usual size of the window, narrower margins make up for the wider sidebar, so that the cards keep their full layout. */
  const inset = (column = 0) => { const taken = sidebar() + column; return windowSize().width - taken < 800 ? Math.min(16, pageInset(taken)) : pageInset(taken); };
  /** In previews the account, the chats and their settings may be the user's own. */
  const corner = (name: Page) => name === "settings" && !settingsListed() && settingsPane.value() !== "general" && CHAT_PANES.some((pane) => pane.name === settingsPane.value()) ? undefined : props.corner?.();
  const appPage = (name: Page, view: () => JSX.Element, heading?: () => JSX.Element): AppPage => ({
    title: () => titleOf(name), heading,
    // The sidebar has the switch of Protection, too, and so has its page.
    trailing: (beside) => <><If when={name !== "overview" && !beside()}><ProtectionStatus /></If><If when={sidebar()}>{corner(name)}</If></>,
    // A page may own a sheet, which the tray's commands wait for.
    view: () => (
      <PageSheets.Provider value={props.registerPageSheet}>
        <If when={!sidebar() && corner(name)}>{(mark) => <View class="flex-row pt-3" style={{ paddingLeft: inset() }}>{mark()}</View>}</If>
        {view()}
      </PageSheets.Provider>
    ),
  });
  const protection = appPage("overview", () => <PageContent status inset={inset()}><Overview besideChat /></PageContent>);
  const agents = appPage("agents", () => <PageContent inset={inset()}><Agents /></PageContent>);
  const models = appPage("models", () => <PageContent inset={inset()}><Models /></PageContent>);
  const usage = appPage("usage", () => <PageContent inset={inset()}><Usage cache={props.usageCache} /></PageContent>);
  const settingsProps = {
    chat: () => chat()?.settings,
    signedOut: () => signIn(),
    openChat: () => { props.focus?.(); navigate("chat"); },
  };
  const settings = appPage("settings", () => <SettingsPanes {...settingsProps} width={windowSize().width - sidebar()} inset={inset} />, () => <SettingsHeading width={windowSize().width - sidebar()} />);
  if (platform.os === "macos") cleanup(setSettingsWindow(() => openSettings(settingsProps)));
  const own = { overview: protection, agents, models, usage, settings };
  const shown = () => { const name = page(); return name === "chat" ? undefined : own[name]; };

  const openUsage = () => navigate("usage", usageSelection(props.usageCache)?.filters);
  const under: { name: Page; open: () => void }[] = [
    ...capabilities.agents ? [{ name: "agents" as const, open: () => props.request("agents") }] : [], { name: "usage", open: openUsage }, { name: "models", open: () => props.request("models") },
  ];
  const inProtection = () => page() === "overview" || under.some(({ name }) => name === page());
  const here = () => page() === "overview" || (!unfolded() && inProtection());
  const unfolded = () => protectionPages.value() === "shown";
  // Whoever goes to one of its pages sees them all. They stay in view until the arrow puts them away.
  effect(() => { if (inProtection()) untracked(() => protectionPages.set("shown")); });
  /** Beside a page in a narrow window what shows without Chat is a menu, as the list of chats is. */
  const menu = linkedSignal(() => { page(); return false; });
  const Protection = (place: { /** Closes the menu it is in, also when the page chosen is the open one. */ onChosen: () => void }) => {
    const open = () => { place.onChosen(); protectionPages.set("shown"); props.request("overview"); };
    const row = pressRow({ label: () => t("home.entry", { state: protectionWord() }), state: () => ({ current: here() ? "page" : undefined }), current: here, onPress: open });
    return <>
      <View {...row.area} class="rounded-(--radius-nav)" classList={row.look()}>
        <row.Target />
        <View class="h-(--height-nav) pointer-coarse:h-(--touch) flex-row items-center gap-2.5 pl-3 pr-2">
          <Icon source={icons.shield} />
          <Text class="min-w-0 shrink truncate text-sm text-foreground" classList={{ "font-medium": here() }}>{titleOf("overview")}</Text>
          <FoldButton label={t("home.pages")} open={unfolded()} onToggle={() => protectionPages.set(unfolded() ? "hidden" : "shown")} />
          <View class="ml-auto flex-row items-center gap-1.5">
            <If when={needsAttention()}>
              <View accessible role="image" accessibilityLabel={protectionWord()} tooltip={protectionState() ? undefined : <Hint label={protectionWord()} />}><Icon source={icons.triangleAlert} size={14} color={toneColor("warning")} /></View>
            </If>
            <RowControl><ProtectionSwitch small /></RowControl>
          </View>
        </View>
        {/* The name of the row says it, too. */}
        <If when={protectionState()}>
          {(words) => <View accessibilityElementsHidden class="pb-2 pl-9.5 pr-2"><Text class={`text-xs ${TONE_TEXT[protectionTone()]}`}>{words()}</Text></View>}
        </If>
      </View>
      <If when={unfolded()}>
        <View class="gap-0.5 pl-6.5">
          <Each of={under} key={({ name }) => name}>{(item) => <Entry label={titleOf(item().name)} selected={page() === item().name} onPress={() => { place.onChosen(); item().open(); }} />}</Each>
        </View>
      </If>
      <If when={page() === "chat" && !!props.corner}><View class="flex-row pb-1 pl-9">{props.corner?.()}</View></If>
    </>;
  };
  const around: Surround = {
    places: (onChosen) => <Protection onChosen={onChosen} />, page: shown, attention: needsAttention, onUsage: openUsage,
    foot: () => <View class="px-2"><RestartButton sidebar /></View>,
    onChat: () => props.request("chat"),
    onSettings: () => navigate("settings"),
    signIn() {
      signIn.set(true);
      return () => signIn.set(false);
    },
    opened(open) {
      // Who has been in Chat stays there when they sign out.
      if (!untracked(lastPage.value)) lastPage.set("chat");
      chat.set(open);
      // The page of a session that takes the place of another opens before the other one goes.
      return () => { if (untracked(chat) === open) chat.set(undefined); };
    },
  };

  /** While Chat opens, or asks to sign in or to unlock, there is no list yet: the way to everything else stays. */
  const Without = () => (
    <View role="navigation" accessibilityLabel={t("page.chat")} class="border-border" classList={{ "w-64 border-r": sidebar() > 0, "border-b": !sidebar() && !shown() }}>
      <If when={sidebar() || shown()}><SidebarTop /></If>
      <View class="gap-0.5 px-2 pb-2 pt-1">
        <Entry icon={icons.squarePen} label={t("page.home")} selected={page() === "chat"} onPress={() => props.request("chat")} />
        <Protection onChosen={() => menu.set(false)} />
      </View>
      <View class="mt-auto">{around.foot()}</View>
      <View class="border-t border-border px-2 py-1">
        <Entry icon={icons.settings} label={titleOf("settings")} selected={page() === "settings"} onPress={() => { menu.set(false); props.request("settings"); }} />
      </View>
    </View>
  );

  return (
    <View class="flex-1" classList={{ "flex-row": sidebar() > 0, "bg-background": !windowMaterial() }}>
      <If when={!chat() && (sidebar() > 0 || !shown())}><Without /></If>
      {/* It stays mounted: a draft and a reply being written survive a look at another page. */}
      <View class="min-h-0 min-w-0 flex-1" classList={{ hidden: !chat() && page() !== "chat" }}>
        <Around.Provider value={around}>
          {props.chat({ active: () => page() === "chat", show: () => { props.focus?.(); props.request("chat"); } })}
        </Around.Provider>
      </View>
      <If when={chat() ? undefined : shown()}>
        {(view) => (
          <View role="region" accessibilityLabel={view().title()} class="min-h-0 min-w-0 flex-1 bg-background">
            <Bar>
              <If when={!sidebar()}><IconButton ghost label={chatText("page.menu")} icon={icons.menu} onPress={() => menu.set(true)} /></If>
              {view().heading?.() ?? <BarTitle text={view().title()} />}{view().trailing(() => sidebar() > 0)}
            </Bar>
            {view().view()}
            <Sheet open={menu() && !sidebar()} side="left" accessibilityLabel={t("page.chat")} onOpenChange={({ open }) => menu.set(open)}
              popupClass="w-80 max-w-[85%] bg-background" backdropClass="bg-neutral-950/40">
              <Layer menu />
              <Without />
            </Sheet>
          </View>
        )}
      </If>
    </View>
  );
}
