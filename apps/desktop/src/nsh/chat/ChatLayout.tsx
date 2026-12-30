// The list of chats and the open chat: side by side where there is room, else
// two pages of a stack. iOS and Android draw the header of a page and take care
// of the way back; elsewhere the page brings its own header.
import { platform, safeAreaInsets, Text, View, type JSX } from "nsh";
import { createNavStack, NavPage, NavStack } from "nsh/base";
import { titleBar } from "nsh/desktop";
import { IconButton, icons, isMobileApp } from "../ui";
import { windowMaterial } from "../ui/platform";
import { UnreadDot } from "./ConversationList";
import { t } from "./i18n";

/** The stack starts in the chat, with the list one step back. */
export function createChatNavigation() {
  const stack = createNavStack<"list" | "chat">(["list", "chat"]);
  return {
    stack,
    openChat: () => { if (!stack.routes().includes("chat")) stack.push("chat"); },
  };
}

/** Android has a bar in the app's colours. iOS keeps its own material. */
const HEADER = platform.os === "android" ? "bg-background text-foreground tint-foreground" : "tint-foreground";
/** iOS gives views 36 pt in the middle of its 44 pt capsule. Taller ones start there too, and so sit too low. */
const HEADER_RIGHT = `flex-row items-center ${platform.os === "ios" ? "h-9 ps-1" : ""}`;

export function ChatLayout(props: {
  wide: boolean;
  navigation: ReturnType<typeof createChatNavigation>;
  title: string;
  /** Whether a reply ended in a chat that is not open. */
  unread: boolean;
  list: () => JSX.Element;
  chat: () => JSX.Element;
  /** Before the title, and what belongs to it. Only where the page draws its header. */
  heading: () => JSX.Element;
  /** At the end of the header. */
  trailing: () => JSX.Element;
}) {
  const { stack } = props.navigation;
  const insets = safeAreaInsets();
  const Bar = (bar: { children?: JSX.Element }) => (
    <View desktop={{ windowDrag: true }} class="h-12 flex-row items-center gap-1 border-b border-border pl-2" style={{ paddingRight: titleBar().right + 8 }}>
      {bar.children}
    </View>
  );
  const back = () => (
    <View>
      <IconButton ghost label={props.unread ? t("page.conversationsUnread") : t("list.chats")} icon={icons.chevronLeft} onPress={() => stack.pop()} />
      <If when={props.unread}><UnreadDot class="absolute right-1 top-1" /></If>
    </View>
  );
  return (
    <View class="flex-1" classList={{ "bg-background": !(props.wide && windowMaterial()) }} style={{ paddingTop: isMobileApp && !props.wide ? 0 : insets().top }}>
      <If when={props.wide} else={
        <NavStack state={stack} class="min-h-0 flex-1">
          {(page) => page === "list" ? (
            <NavPage title={t("list.chats")} headerBackTitle={platform.os === "android" && props.unread ? t("page.conversationsUnread") : t("list.chats")} headerClass={HEADER}
              header={<Bar><Text role="header" accessibilityLevel={1} class="min-w-0 flex-1 truncate pl-3 text-sm font-semibold text-foreground">{t("list.chats")}</Text></Bar>}
              class="flex-1 bg-background" style={{ paddingBottom: insets().bottom }}>
              {props.list()}
            </NavPage>
          ) : (
            <NavPage title={props.title} headerClass={HEADER} headerRight={<View class={HEADER_RIGHT}>{props.trailing()}</View>}
              header={<Bar>{back()}{props.heading()}{props.trailing()}</Bar>} class="flex-1 bg-background">
              {props.chat()}
            </NavPage>
          )}
        </NavStack>
      }>
        <View class="min-h-0 flex-1 flex-row">
          <View role="navigation" accessibilityLabel={t("list.chats")} class="w-64 border-r border-border">{props.list()}</View>
          <View role="region" accessibilityLabel={props.title} class="min-w-0 flex-1 bg-background">
            <Bar>{props.heading()}{props.trailing()}</Bar>
            {props.chat()}
          </View>
        </View>
      </If>
    </View>
  );
}
