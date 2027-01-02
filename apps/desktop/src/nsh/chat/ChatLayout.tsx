// The list of chats and the open chat: side by side where there is room, else
// the chat with the list in a side menu, as in other chat apps. iOS and Android
// draw the header of the page; elsewhere the page brings its own.
import { Image, keyboardFrame, platform, safeAreaInsets, Scroll, signal, Storage, Text, token, untracked, View, type JSX, type ViewRef } from "nsh";
import { createNavStack, NavPage, NavStack, Sheet } from "nsh/base";
import { titleBar } from "nsh/desktop";
import phala from "../assets/service-phala.svg";
import { Button, IconButton, icons, isMobileApp, isTiny, SLIDE, slideNext } from "../ui";
import { PaneList } from "../ui/Panes";
import { CHAT_PANES, type ChatPane } from "./SettingsSheet";
import { Layer } from "../ui/Layer";
import { windowMaterial } from "../ui/platform";
import { UnreadDot } from "./ConversationList";
import { t } from "./i18n";
import type { AppPage } from "./surround";

const HIDDEN = "chat.sidebarHidden";

export function createChatNavigation(onChat?: () => void) {
  const menu = signal(false);
  /** Whether the user put the sidebar away, where it stands beside the chat. */
  const hidden = signal(false);
  /** It is out of view. While it slides it is not, in either direction. */
  const gone = signal(false);
  const beside = signal(false);
  let sliding: ReturnType<typeof setTimeout> | undefined;
  let begins = 0;
  void Storage.getItem(HIDDEN).then((value) => { for (const each of [hidden, gone, beside]) each.set(value === "1"); }, () => {});
  const stack = createNavStack<"conversation" | "settings" | ChatPane>(["conversation"]);
  return {
    stack,
    /** The user's way back takes the page away by itself. */
    showSettings(shown: boolean, pane?: ChatPane) {
      if (shown === untracked(stack.routes).includes("settings")) return;
      if (!shown) stack.popToRoot();
      else stack.setRoutes(pane ? ["conversation", "settings", pane] : ["conversation", "settings"]);
    },
    menu,
    hidden: () => hidden(),
    /** Whether the sidebar is not drawn, and whether its place is beside the window. */
    gone: () => gone(),
    beside: () => beside(),
    toggleSidebar() {
      const away = !hidden();
      hidden.set(away);
      gone.set(false);
      // Drawn in the place it slides from first.
      cancelAnimationFrame(begins);
      clearTimeout(sliding);
      begins = requestAnimationFrame(() => {
        slideNext();
        beside.set(away);
        if (away) sliding = setTimeout(() => gone.set(true), SLIDE + 50);
      });
      void Storage.setItem(HIDDEN, hidden() ? "1" : "0").catch(() => {});
    },
    openChat: () => { onChat?.(); menu.set(false); },
  };
}

/** Android has a bar in the app's colours. iOS keeps its own material. */
const HEADER = platform.os === "android" ? "bg-background text-foreground tint-foreground" : "tint-foreground";
/** iOS gives views 36 pt in the middle of its 44 pt capsule. Taller ones start there too, and so sit too low. */
const HEADER_ITEM = `flex-row items-center ${platform.os === "ios" ? "h-9 ps-1" : ""}`;

/** The header of a page where the system draws none. `edge`: nothing is beside it, so the buttons of the window are over it. */
export function Bar(props: { edge?: boolean; children?: JSX.Element }) {
  return (
    <View desktop={{ windowDrag: true }} class="h-(--height-bar) flex-row items-center gap-1" style={{ paddingLeft: (props.edge ? titleBar().left : 0) + 14, paddingRight: titleBar().right + 14 }}>
      {props.children}
    </View>
  );
}

export function BarTitle(props: { text: string }) {
  return <Text role="header" accessibilityLevel={1} class="min-w-0 flex-1 truncate pl-2 text-sm font-medium text-foreground">{props.text}</Text>;
}

/** Something needs the user. The label beside it says so in words. */
const AttentionDot = (props: { class?: string }) => <View accessibilityElementsHidden class={`size-2 rounded-full bg-warning ${props.class ?? ""}`} />;

/** Above a sidebar: whose app this is, after the buttons of the window, and what puts the sidebar away. */
export function SidebarTop(props: { children?: JSX.Element }) {
  return (
    <View desktop={{ windowDrag: true }} class="h-(--height-bar) flex-row items-center gap-2 pr-2.5" style={{ paddingLeft: titleBar().left ? titleBar().left + 8 : 20 }}>
      <Image src={phala} accessibilityElementsHidden class="size-5" />
      <Text class="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">Phala</Text>
      {props.children}
    </View>
  );
}

/** At the corner of the picture of a button, which is larger for a finger. */
const DOT = "absolute right-1 top-1 pointer-coarse:right-2.5 pointer-coarse:top-2.5";

export function ChatLayout(props: {
  wide: boolean;
  navigation: ReturnType<typeof createChatNavigation>;
  title: string;
  /** Whether a reply ended in a chat that is not open. */
  unread: boolean;
  /** Something in the sidebar needs the user, which has to show where it is away. */
  attention?: boolean;
  /** What went wrong with the chats, which the sidebar says too. */
  trouble?: string;
  /** Takes what stands above it, which goes with the list where little height is left. */
  list: (top?: () => JSX.Element) => JSX.Element;
  chat: () => JSX.Element;
  /** The settings as a page of their own, on phones. */
  settings: (pane: ChatPane) => JSX.Element;
  onPane: (pane?: ChatPane) => void;
  onSettingsClose: () => void;
  onCreate: () => void;
  /** Puts the focus into the message field, where there is one. */
  onSkip: () => void;
  /** Another page of the app around the chat, in its place. */
  page?: AppPage;
  /** Before the title, and what belongs to it. Only where the page draws its header. */
  heading: () => JSX.Element;
  /** At the end of the header. */
  trailing: () => JSX.Element;
}) {
  const { stack, menu } = props.navigation;
  const insets = safeAreaInsets();
  const away = () => props.wide && props.navigation.hidden();
  const title = () => props.page?.title() ?? props.title;
  const heading = () => <If when={props.page} else={props.heading()}>{(page) => <>{page().heading?.() ?? <BarTitle text={page().title()} />}</>}</If>;
  const trailing = () => <If when={props.page} else={props.trailing()}>{(page) => <>{page().trailing(() => props.wide && !away())}</>}</If>;
  const content = () => <If when={props.page} else={props.chat()}>{(page) => <>{page().view()}</>}</If>;
  const toggles: { list?: ViewRef; page?: ViewRef } = {};
  /** One stands in the sidebar, one on the page while that is away. The one that takes the other's place takes its focus. */
  const toggle = (place: keyof typeof toggles) => (
    <View>
      <IconButton ghost ref={(button) => { toggles[place] = button; }} label={away() && props.trouble ? `${t("page.sidebar")}. ${props.trouble}` : t(away() && props.attention ? "page.sidebarAttention" : "page.sidebar")} icon={icons.panelLeft}
        onPress={() => { props.navigation.toggleSidebar(); requestAnimationFrame(() => toggles[away() ? "page" : "list"]?.focus()); }} />
      <If when={away() && (props.attention || props.trouble)}><AttentionDot class={DOT} /></If>
    </View>
  );
  const opener = () => (
    <View>
      <IconButton ghost label={props.trouble ? `${t("page.menu")}. ${props.trouble}` : t(props.attention ? "page.menuAttention" : props.unread ? "page.menuUnread" : "page.menu")} icon={icons.menu} onPress={() => menu.set(true)} />
      <If when={props.attention || props.trouble} else={<If when={props.unread}><UnreadDot class={DOT} /></If>}><AttentionDot class={DOT} /></If>
    </View>
  );
  let region: ViewRef | undefined;
  /** The page takes the focus, and is no stop of its own. Not `false` then: NSH leaves the focus in a text field when what is pressed is in a view that says so. */
  const landed = signal<true | undefined>(undefined);
  const skip = () => {
    if (!props.page) return props.onSkip();
    landed.set(true);
    requestAnimationFrame(() => region?.focus());
  };
  return (
    <View class="flex-1" classList={{ "bg-background": !(props.wide && windowMaterial()) }} style={{ paddingTop: isMobileApp && !props.wide ? 0 : insets().top }}>
      <If when={props.wide} else={<>
        <NavStack state={stack} class="min-h-0 flex-1">
          {(route) => route === "settings" ? (
            <NavPage title={t("common.settings")} headerClass={HEADER} onDismiss={props.onSettingsClose} class="flex-1 bg-background">
              <Scroll class="flex-1"><View style={{ paddingBottom: insets().bottom }}>
                <PaneList label={t("settings.panes")} panes={CHAT_PANES} onChoose={(pane) => { props.onPane(pane); stack.push(pane); }} />
              </View></Scroll>
            </NavPage>
          ) : route !== "conversation" ? (
            <NavPage title={CHAT_PANES.find(({ name }) => name === route)?.title()} headerClass={HEADER} onDismiss={() => props.onPane()} class="flex-1 bg-background">
              <Scroll class="flex-1" keyboardShouldPersistTaps="handled"><View class="px-4 pt-4" style={{ paddingBottom: Math.max(keyboardFrame().height, insets().bottom) + 16 }}>{props.settings(route)}</View></Scroll>
            </NavPage>
          ) : (
            <NavPage title={title()} headerClass={HEADER} headerLeft={<View class={HEADER_ITEM}>{opener()}</View>} headerRight={<View class={HEADER_ITEM}>{trailing()}</View>}
              header={<If when={!isTiny()}><Bar edge>{opener()}{heading()}{trailing()}</Bar></If>} class="flex-1 bg-background">
              {content()}
            </NavPage>
          )}
        </NavStack>
        {/* Escape, a press beside it and the Back of Android close it. */}
        <Sheet open={menu()} side="left" accessibilityLabel={t("list.chats")} onOpenChange={({ open }) => menu.set(open)}
          popupClass="w-80 max-w-[85%] bg-sidebar" backdropClass="bg-neutral-950/40">
          <View class="min-h-0 flex-1" style={{ paddingTop: insets().top, paddingBottom: insets().bottom }}>
            <Layer menu />
            {props.list(() => <SidebarTop />)}
          </View>
        </Sheet>
      </>}>
        <View class="min-h-0 flex-1 flex-row overflow-hidden">
          <View role="navigation" accessibilityLabel={t("list.chats")} class="w-(--width-sidebar) shrink-0" classList={{ "bg-sidebar": !windowMaterial(), hidden: props.navigation.gone() }} style={{ marginLeft: props.navigation.beside() ? -token("width-sidebar") : 0 }}>
            <SidebarTop>
              {/* The first stop of the keyboard: past the whole sidebar. Over the name, and seen only with the focus. */}
              <View class="absolute top-2 opacity-0 focus-within:opacity-100" style={{ left: titleBar().left + 8, pointerEvents: "none" }}>
                <Button variant="primary" label={t(props.page ? "page.skipToPage" : "page.skipToChat")} onPress={skip} />
              </View>
              {toggle("list")}
            </SidebarTop>
            {props.list()}
          </View>
          <View ref={(view) => { region = view; }} focusable={landed()} onBlur={() => landed.set(undefined)} role="region" accessibilityLabel={title()} class="min-w-0 flex-1 bg-background">
            <Bar edge={away()}>
              <If when={away()}>{toggle("page")}<IconButton ghost label={t("page.newChat")} icon={icons.squarePen} onPress={() => props.onCreate()} /></If>
              {heading()}{trailing()}
            </Bar>
            {content()}
          </View>
        </View>
      </If>
    </View>
  );
}
