// The app with Chat: one sidebar, with Protection above the chats, and a new chat as the home.
// All that is particular to this arrangement is in this file.
import { effect, signal, untracked, View, windowSize, type JSX } from "nsh";
import { Bar, BarTitle, SidebarTop } from "../chat/ChatLayout";
import { Entry } from "../chat/ConversationList";
import { type AppPage, Around, type Surround } from "../chat/surround";
import { Agents } from "../Agents";
import { Models } from "../Models";
import { Overview } from "../Overview";
import { PageContent, pageInset } from "../pages/PageContent";
import { ProtectionStatus } from "../pages/protection";
import { lastPage, navigate, page, titleOf, type Page } from "../session";
import { Settings } from "../Settings";
import { Link, List, SectionTitle } from "../settings/controls";
import { RestartButton } from "../settings/Updates";
import type { HomeProps } from "../shell";
import { Button, Icon, icons, toneColor } from "../ui";
import { windowMaterial } from "../ui/platform";
import { PageSheets } from "../ui/Sheet";
import { Usage, usageSelection } from "../Usage";
import { t } from "../i18n";
import { needsAttention, protectedNow, protectionWord, usesProxy } from "./state";

/** As wide as the chat page draws it. */
const SIDEBAR = 256;
/** The window of the app is never narrower, but its previews are. */
const sidebar = () => windowSize().width >= 720 ? SIDEBAR : 0;

export function Home(props: HomeProps & { /** At the end of each header, in previews. */ corner?: () => JSX.Element }) {
  /** The chat page, once somebody is signed in and the chats are open. It brings the sidebar. */
  const chat = signal<{ settings: () => void } | undefined>(undefined);
  /** Who comes from the app without Chat finds Protection first, not a sign-in page. It holds until they choose a page. */
  const signIn = signal(false);
  effect(() => { if (signIn() && !lastPage.value() && page() === "chat" && usesProxy()) untracked(() => navigate("overview")); });

  /** At the usual size of the window, narrower margins make up for the wider sidebar, so that the cards keep their full layout. */
  const inset = () => windowSize().width - sidebar() < 800 ? Math.min(16, pageInset(sidebar())) : pageInset(sidebar());
  const appPage = (name: Page, view: () => JSX.Element, trailing = () => <ProtectionStatus />): AppPage => ({
    title: () => titleOf(name),
    trailing: () => <>{trailing()}{props.corner?.()}</>,
    // A page may own a sheet, which the tray's commands wait for.
    view: () => <PageSheets.Provider value={props.registerPageSheet}>{view()}</PageSheets.Provider>,
  });
  const protection = appPage("overview", () => <PageContent status inset={inset()}><Overview /></PageContent>,
    () => <Button label={titleOf("models")} variant="ghost" trailingIcon={icons.chevronRight} onPress={() => navigate("models")} />);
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

  const Protection = () => (
    <Entry icon={icons.shield} label={titleOf("overview")} accessibilityLabel={t("home.entry", { state: protectionWord() })} selected={["overview", "agents", "models"].includes(page())} onPress={() => props.request("overview")}>
      <If when={needsAttention()} else={<View class="mx-[3px] size-2 rounded-full" classList={{ "bg-signal": protectedNow(), "border border-muted-foreground": !protectedNow() }} />}>
        <Icon source={icons.triangleAlert} size={14} color={toneColor("warning")} />
      </If>
    </Entry>
  );
  const openUsage = () => navigate("usage", usageSelection(props.usageCache)?.filters);
  const around: Surround = {
    places: Protection, page: shown, attention: needsAttention, onUsage: openUsage,
    foot: () => <View class="px-2"><RestartButton sidebar /></View>,
    onChat: () => navigate("chat"),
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
        <Entry icon={icons.chartNoAxesColumn} label={titleOf("usage")} selected={shown() === usage} onPress={openUsage} />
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
            <Bar><BarTitle text={view().title()} />{view().trailing()}</Bar>
            {view().view()}
          </View>
        )}
      </If>
    </View>
  );
}
