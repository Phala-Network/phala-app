// The app with Chat: one sidebar, with Protection and its pages above the chats, and a new chat as the home.
// All that is particular to this arrangement is in this file.
import { effect, signal, Text, untracked, View, windowSize, type JSX } from "nsh";
import { Bar, BarTitle, SidebarTop } from "../chat/ChatLayout";
import { Entry } from "../chat/ConversationList";
import { type AppPage, Around, type Surround } from "../chat/surround";
import { Agents } from "../Agents";
import { Models } from "../Models";
import { Overview } from "../Overview";
import { PageContent, pageInset } from "../pages/PageContent";
import { ProtectionStatus, ProtectionSwitch } from "../pages/protection";
import { lastPage, navigate, page, protectionPages, state, titleOf, type Page } from "../session";
import { Settings } from "../Settings";
import { Link, List, SectionTitle } from "../settings/controls";
import { RestartButton } from "../settings/Updates";
import type { HomeProps } from "../shell";
import { Icon, icons, PressTarget, TONE_TEXT, toneColor } from "../ui";
import { windowMaterial } from "../ui/platform";
import { PageSheets } from "../ui/Sheet";
import { Usage, usageSelection } from "../Usage";
import { t } from "../i18n";
import { needsAttention, protectionState, protectionWord, usesProxy } from "./state";

/** As wide as the chat page draws it. */
const SIDEBAR = 256;
/** The window of the app is never narrower, but its previews are. */
const sidebar = () => windowSize().width >= 720 ? SIDEBAR : 0;

export function Home(props: HomeProps & { /** In previews, in each header, or below it where that is narrow, and under Protection beside Chat. */ corner?: () => JSX.Element }) {
  /** The chat page, once somebody is signed in and the chats are open. It brings the sidebar. */
  const chat = signal<{ settings: () => void } | undefined>(undefined);
  /** Who comes from the app without Chat finds Protection first, not a sign-in page. It holds until they choose a page. */
  const signIn = signal(false);
  effect(() => { if (signIn() && !lastPage.value() && page() === "chat" && usesProxy()) untracked(() => navigate("overview")); });

  /** At the usual size of the window, narrower margins make up for the wider sidebar, so that the cards keep their full layout. */
  const inset = () => windowSize().width - sidebar() < 800 ? Math.min(16, pageInset(sidebar())) : pageInset(sidebar());
  const appPage = (name: Page, view: () => JSX.Element): AppPage => ({
    title: () => titleOf(name),
    // The sidebar has the switch of Protection, too, and so has its page.
    trailing: (beside) => <><If when={name !== "overview" && !beside()}><ProtectionStatus /></If><If when={sidebar()}>{props.corner?.()}</If></>,
    // A page may own a sheet, which the tray's commands wait for.
    view: () => (
      <PageSheets.Provider value={props.registerPageSheet}>
        <If when={!sidebar() && !!props.corner}><View class="flex-row pt-3" style={{ paddingLeft: inset() }}>{props.corner?.()}</View></If>
        {view()}
      </PageSheets.Provider>
    ),
  });
  const protection = appPage("overview", () => <PageContent status inset={inset()}><Overview /></PageContent>);
  const agents = appPage("agents", () => <PageContent inset={inset()}><Agents /></PageContent>);
  const models = appPage("models", () => <PageContent inset={inset()}><Models /></PageContent>);
  const usage = appPage("usage", () => <PageContent inset={inset()}><Usage cache={props.usageCache} /></PageContent>);
  const settings = appPage("settings", () => (
    <PageContent inset={inset()}>
      <If when={chat()}>
        {(open) => (
          <View>
            <SectionTitle title={t("page.chat")} />
            <List><Link title={t("home.chatSettings")} description={t("home.chatSettingsText")} onPress={() => open().settings()} /></List>
          </View>
        )}
      </If>
      <Settings />
    </PageContent>
  ));
  const own = { overview: protection, agents, models, usage, settings };
  const shown = () => { const name = page(); return name === "chat" ? undefined : own[name]; };

  const openUsage = () => navigate("usage", usageSelection(props.usageCache)?.filters);
  const under: { name: Page; open: () => void }[] = [
    { name: "agents", open: () => props.request("agents") }, { name: "usage", open: openUsage }, { name: "models", open: () => props.request("models") },
  ];
  const inProtection = () => page() === "overview" || under.some(({ name }) => name === page());
  const here = () => page() === "overview" || (!unfolded() && inProtection());
  const unfolded = () => protectionPages.value() === "shown";
  // Whoever is on one of its pages sees them all. They stay in view until the arrow puts them away.
  effect(() => { if (inProtection()) untracked(() => protectionPages.set("shown")); });
  const open = () => { protectionPages.set("shown"); props.request("overview"); };
  const Protection = () => <>
    <View class="rounded-(--radius-nav)" classList={{ "bg-accent": here(), "hover:bg-muted": !here() }}>
    <View class="h-(--height-nav) pointer-coarse:h-(--touch) flex-row items-center pr-2">
      <PressTarget accessibilityLabel={t("home.entry", { state: protectionWord() })} accessibilityState={{ current: here() ? "page" : undefined }}
        onPress={open} class="h-full min-w-0 flex-1 flex-row items-center gap-2.5 rounded-(--radius-nav) pl-3">
        <Icon source={icons.shield} />
        <Text class="min-w-0 flex-1 truncate text-sm text-foreground" classList={{ "font-medium": here() }}>{titleOf("overview")}</Text>
      </PressTarget>
      <PressTarget accessibilityLabel={t("home.pages")} accessibilityState={{ expanded: unfolded() }} onPress={() => protectionPages.set(unfolded() ? "hidden" : "shown")}
        class="h-full w-7 pointer-coarse:w-(--touch) items-center justify-center rounded-(--radius-nav)">
        <Icon source={unfolded() ? icons.chevronDown : icons.chevronRight} size={12} muted />
      </PressTarget>
      <If when={needsAttention()}>
        <View accessible role="image" accessibilityLabel={protectionWord()} tooltip={protectionWord()} class="mr-1.5"><Icon source={icons.triangleAlert} size={14} color={toneColor("warning")} /></View>
      </If>
      <ProtectionSwitch small />
    </View>
    {/* The name of the button above says it, too. */}
    <If when={protectionState()}>
      {(words) => <View accessibilityElementsHidden onPress={open} focusable={false} class="pb-2 pl-9.5 pr-2"><Text class={`text-xs ${TONE_TEXT[state().protection.tone]}`}>{words()}</Text></View>}
    </If>
    </View>
    <If when={unfolded()}>
      <View class="gap-0.5 pl-6.5">
        <Each of={under} key={({ name }) => name}>{(item) => <Entry label={titleOf(item().name)} selected={page() === item().name} onPress={item().open} />}</Each>
      </View>
    </If>
    <If when={page() === "chat" && !!props.corner}><View class="flex-row pb-1 pl-9">{props.corner?.()}</View></If>
  </>;
  const around: Surround = {
    places: Protection, page: shown, attention: needsAttention, onUsage: openUsage,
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
      return () => chat.set(undefined);
    },
  };

  /** While Chat asks to sign in or to unlock, there is no list yet: the way to everything else stays. */
  const Without = () => (
    <View role="navigation" accessibilityLabel={t("page.chat")} class="border-border" classList={{ "w-64 border-r": sidebar() > 0, "border-b": !sidebar() }}>
      <If when={sidebar()}><SidebarTop /></If>
      <View class="gap-0.5 px-2 pb-2 pt-1">
        <Entry icon={icons.squarePen} label={t("page.home")} selected={page() === "chat"} onPress={() => props.request("chat")} />
        <Protection />
      </View>
      <View class="mt-auto">{around.foot()}</View>
      <View class="border-t border-border p-2">
        <Entry icon={icons.settings} label={titleOf("settings")} selected={page() === "settings"} onPress={() => props.request("settings")} />
      </View>
    </View>
  );

  return (
    <View class="flex-1" classList={{ "flex-row": sidebar() > 0, "bg-background": !windowMaterial() }}>
      <If when={!chat()}><Without /></If>
      {/* It stays mounted: a draft and a reply being written survive a look at another page. */}
      <View class="min-h-0 min-w-0 flex-1" classList={{ hidden: !chat() && page() !== "chat" }}>
        <Around.Provider value={around}>
          {props.chat({ active: () => page() === "chat", show: () => { props.focus?.(); props.request("chat"); } })}
        </Around.Provider>
      </View>
      <If when={chat() ? undefined : shown()}>
        {(view) => (
          <View role="region" accessibilityLabel={view().title()} class="min-h-0 min-w-0 flex-1 bg-background">
            <Bar><BarTitle text={view().title()} />{view().trailing(() => true)}</Bar>
            {view().view()}
          </View>
        )}
      </If>
    </View>
  );
}
