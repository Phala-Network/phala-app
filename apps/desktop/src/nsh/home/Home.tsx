// The app with Chat: one sidebar, with Agents above the chats, and a new chat as the
// home, with the proxy's cards under the message box. All that is particular to this
// arrangement (variant A) is in this file; the parts it places are in Cards.tsx and ToolsPages.tsx.
import { effect, signal, Text, untracked, View, windowSize, type JSX } from "nsh";
import { Bar, BarTitle, SidebarTop } from "../chat/ChatLayout";
import { Entry } from "../chat/ConversationList";
import { type AppPage, Around, type Surround } from "../chat/surround";
import { ProtectionStatus } from "../pages/protection";
import { homeAsked, navigate, page, titleOf } from "../session";
import { RestartButton } from "../settings/Updates";
import type { HomeProps } from "../shell";
import { IconButton, icons, TONE_TEXT } from "../ui";
import { windowMaterial } from "../ui/platform";
import { PageSheets } from "../ui/Sheet";
import { t } from "../i18n";
import { Cards } from "./Cards";
import { sessionLine } from "./data";
import { toolsWord } from "./state";
import { SettingsPage, ToolsPages } from "./ToolsPages";

/** As wide as the chat page draws it. */
const SIDEBAR = 256;
/** The window of the app is never narrower, but its previews are. */
const sidebar = () => windowSize().width >= 720 ? SIDEBAR : 0;

export function Home(props: HomeProps & { /** At the end of each header, in previews. */ corner?: () => JSX.Element }) {
  /** The chat page, once somebody is signed in and the chats are open. It brings the sidebar. */
  const chat = signal<{ settings: () => void; create: () => void } | undefined>(undefined);
  effect(() => { if (homeAsked()) untracked(() => chat()?.create()); });

  const tools: AppPage = {
    title: () => titleOf("agents"),
    trailing: () => <>
      {props.corner?.()}
      <ProtectionStatus />
      <IconButton ghost label={titleOf("settings")} icon={icons.settings} onPress={() => navigate("settings")} />
    </>,
    view: () => <Page><ToolsPages sidebar={sidebar()} usageCache={props.usageCache} /></Page>,
  };
  const settings: AppPage = {
    title: () => titleOf("settings"),
    trailing: () => <>{props.corner?.()}<View class="mr-2"><ProtectionStatus /></View></>,
    view: () => <Page><SettingsPage sidebar={sidebar()} onChatSettings={chat()?.settings} /></Page>,
  };
  /** A page may own a sheet, which the tray's commands wait for. */
  const Page = (own: { children?: JSX.Element }) => <PageSheets.Provider value={props.registerPageSheet}>{own.children}</PageSheets.Provider>;
  const shown = () => page() === "chat" ? undefined : page() === "settings" ? settings : tools;

  const Tools = () => (
    <Entry icon={icons.bot} label={titleOf("agents")} accessibilityLabel={t("home.entry", { state: toolsWord().text })} selected={shown() === tools} onPress={() => props.request("agents")}>
      <Text class={`text-xs ${TONE_TEXT[toolsWord().tone]}`}>{toolsWord().text}</Text>
    </Entry>
  );
  const around: Surround = {
    places: Tools, page: shown,
    foot: () => <View class="px-2"><RestartButton sidebar /></View>,
    cards: (own) => <Page><Cards chat={own} /></Page>,
    onChat: () => navigate("chat"),
    onSettings: () => navigate("settings"),
    usage: { session: sessionLine, open: () => navigate("usage") },
    opened(open) {
      chat.set(open);
      return () => chat.set(undefined);
    },
  };

  /** While Chat asks to sign in or to unlock, there is no list yet: the way to everything else stays. */
  const Without = () => (
    <View role="navigation" accessibilityLabel={titleOf("overview")} class="border-border" classList={{ "w-64 border-r": sidebar() > 0, "border-b": !sidebar() }}>
      <If when={sidebar()}><SidebarTop /></If>
      <View class="gap-0.5 px-2 pb-2 pt-1">
        <Entry icon={icons.messageCircle} label={titleOf("overview")} selected={page() === "chat"} onPress={() => props.request("chat")} />
        <Tools />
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
        {(own) => (
          <View role="region" accessibilityLabel={own().title()} class="min-h-0 min-w-0 flex-1 bg-background">
            <Bar><BarTitle text={own().title()} />{own().trailing()}</Bar>
            {own().view()}
          </View>
        )}
      </If>
    </View>
  );
}
