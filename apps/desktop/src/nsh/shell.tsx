// The window around the pages of an entry: `App.tsx` and `AppWithChat.tsx`.
import { cleanup, colorScheme, effect, Image, keymap, mount, platform, Scroll, type JSX, signal, Text, untracked, UrlScheme, View, windowSize } from "nsh";
import { Head } from "nsh/web";
import { Application, currentWindow, titleBar, Window, type MenuItem } from "nsh/desktop";
import lightIcon from "./assets/app-icon-light.png";
import darkIcon from "./assets/app-icon-dark.png";
import { addChat, api, backendConnected, backendUnavailable, startBackend, startingBackend, initialize, isWeb, navigate, notify, page, pages, report, retryConnection, signIn, state, status, titleOf, type Page } from "./session";
import { Button, Card, Field, Icon, IconButton, icons, Muted, PressTarget } from "./ui";
import { TAGLINE } from "../shared/contracts";
import { Choices } from "./ui/Choices";
import { Notifications } from "./ui/Notifications";
import { PageSheets } from "./ui/Sheet";
import { ProtectionStatus } from "./pages/protection";
import { mainWindow } from "./main-window";
import { DesktopMenus } from "./menus";
import { windowMaterial } from "./ui/platform";
import { followAgents } from "./pages/agents";
import { cancelConfirmations } from "./confirm";
import { Overview } from "./Overview";
import { Models } from "./Models";
import { Agents } from "./Agents";
import { Usage, usageSelection, type UsageCache } from "./Usage";
import { RestartButton } from "./settings/Updates";
import { checkForUpdates, checks, startUpdates } from "./settings/update-state";
import { createMenuNavigation, Settings, WorkspaceDialog } from "./Settings";
import { errorText, serviceReason, t } from "./i18n";

const compact = () => windowSize().width <= 620;
/** Chat has a list of its own beside it, so the navigation only shows icons. */
const iconsOnly = () => compact() || page() === "chat";
const sidebarWidth = () => {
  const width = windowSize().width;
  // Wide enough for the window buttons of macOS.
  if (page() === "chat") return Math.max(56, titleBar().left);
  if (width <= 440) return 56;
  if (width <= 620) return 68;
  return width <= 780 ? 172 : 196;
};

// Keep the page and its heading on the same 960-point column. Only the
// header's trailing edge needs clearance for native window controls.
function pageInset() {
  const width = windowSize().width;
  return Math.max(width < 768 ? 12 : 24, (width - sidebarWidth() - 960) / 2);
}

const navigationIcons = { chat: icons.messageCircle, overview: icons.layoutGrid, agents: icons.bot, usage: icons.chartNoAxesColumn, models: icons.boxes, settings: icons.settings };

const appIcon = () => platform.os === "macos" && colorScheme() === "dark" ? darkIcon : lightIcon;

function Brand() {
  return (
    <View class="min-h-[38px] flex-row items-center gap-2" classList={{ "justify-center": iconsOnly() }}>
      <Image src={appIcon()} class="size-9" />
      <If when={!iconsOnly()}>
        <View class="flex-1 gap-0.5">
          <Text class="text-sm font-semibold text-foreground max-[780px]:text-xs">Phala</Text>
          <Text class="text-xs text-muted-foreground">{TAGLINE}</Text>
        </View>
      </If>
    </View>
  );
}

function Login() {
  const password = signal("");
  const failure = signal("");
  const busy = signal(false);
  async function submit() {
    if (busy() || !password()) return;
    busy.set(true);
    notify("");
    failure.set("");
    try {
      await signIn(password());
    } catch (error) {
      failure.set(errorText(error));
    } finally {
      password.set("");
      busy.set(false);
    }
  }
  return (
    <Scroll class="flex-1" contentClass="grow items-center justify-center p-5">
      <View class="w-full max-w-sm gap-5 rounded-(--radius-card) border border-border bg-card p-6 shadow-sm">
        <View class="gap-3">
          <Image src={appIcon()} class="size-10" />
          <Text class="text-lg font-medium text-foreground">{t("shell.signInTitle")}</Text>
          <Muted text={t("shell.signInText")} />
        </View>
        <View class="gap-2">
          <Field autoFocus disabled={busy()} label={t("shell.password")} value={password()} onChange={password.set} onSubmit={submit} secret />
          <If when={failure()}>
            <View class="flex-row items-center gap-2">
              <Text role="alert" class="min-w-0 flex-1 text-sm text-destructive">{failure()}</Text>
              <IconButton ghost size="sm" icon={icons.x} label={t("shell.dismiss")} onPress={() => failure.set("")} />
            </View>
          </If>
        </View>
        <Button label={busy() ? t("shell.signingIn") : t("shell.signIn")} variant="primary" loading={busy()} onPress={submit} disabled={busy() || !password()} />
        <Text class="text-sm text-muted-foreground">{t("shell.passwordHelp")} <Text class="font-mono text-xs">phala-ai web-ui password show</Text></Text>
      </View>
    </Scroll>
  );
}

function Navigation(props: { usageCache: UsageCache }) {
  const selectTab = (next: Page) => {
    navigate(next, next === "usage" ? usageSelection(props.usageCache)?.filters : undefined);
  };
  return (
    <View style={{ width: sidebarWidth() }} class="gap-0.5 border-r border-sidebar-border px-2" classList={{ "bg-sidebar": !windowMaterial() }}>
      <View desktop={{ windowDrag: true }} class="mb-5" classList={{ "pl-1.5": !iconsOnly() }} style={{ paddingTop: titleBar().left > 0 ? titleBar().height : 12 }}>
        <Brand />
      </View>
      <Each of={pages}>{(item) => (
        <PressTarget onPress={() => selectTab(item())} selected={page() === item()} accessibilityLabel={titleOf(item())}
          class="h-(--height-nav) flex-row items-center gap-2.5 rounded-(--radius-nav) px-2.5 hover:bg-sidebar-accent"
          classList={{ "bg-sidebar-accent": page() === item(), "justify-center": iconsOnly() }}>
          <Icon source={navigationIcons[item()]} />
          <If when={!iconsOnly()}><Text class="text-sm text-foreground" classList={{ "font-semibold": page() === item() }}>{titleOf(item())}</Text></If>
        </PressTarget>
      )}</Each>
      <View class="mt-auto items-center pb-3">
        <RestartButton sidebar compact={windowSize().width <= 780 || iconsOnly()} />
      </View>
    </View>
  );
}

function PageContent(props: { children: JSX.Element }) {
  return (
    <Scroll class="flex-1">
      <View class="gap-4 py-4" style={{ paddingLeft: pageInset(), paddingRight: pageInset() }}>
        <If when={page() !== "overview" && backendUnavailable()}>
          <Card title={t("shell.serviceDown")}>
            <Muted text={state().error ? serviceReason(state().error ?? "", state().errorCode) : t("shell.serviceDownText")} />
            <Button label={t("shell.reconnect")} loading={startingBackend()} onPress={() => void startBackend()} />
          </Card>
        </If>
        {props.children}
      </View>
    </Scroll>
  );
}

/** Chat, as an entry adds it. It stays mounted, so a draft survives a look at another page. */
type ChatView = (props: { active: () => boolean; /** Brings it to the front. */ show: () => void }) => JSX.Element;
export interface Chat {
  view: ChatView;
  /** Its menu in the menu bar of macOS. `show` brings its page to the front. */
  menu: (show: () => void) => MenuItem;
  /** Its entry in the tray's menu. */
  tray: (show: () => void) => () => MenuItem;
}

function Workspace(props: { focus?: () => void; chat?: Chat }) {
  cleanup(startUpdates(api, checks()));
  effect(() => {
    if (backendConnected()) untracked(() => void checkForUpdates());
  });
  cleanup(cancelConfirmations);
  followAgents();
  const usageCache: UsageCache = {};
  const { request, resume, registerPageSheet } = createMenuNavigation();
  effect(resume);
  if (isWeb) keymap.bind("mod+,", () => request("settings"));
  if (props.focus) DesktopMenus(props.focus, request, props.chat);
  return (
    <View class="flex-1 flex-row">
      <Head title={`${titleOf(page())} · Phala`} />
      <Navigation usageCache={usageCache} />
      <If when={props.chat}>
        {(chat) => <View class="min-w-0 flex-1" style={{ display: page() === "chat" ? "flex" : "none" }}>{chat().view({ active: () => page() === "chat", show: () => { props.focus?.(); request("chat"); } })}</View>}
      </If>
      <If when={page() !== "chat"}><View class="flex-1 bg-background">
        <View desktop={{ windowDrag: true }} class="justify-center pt-2" style={{
          minHeight: Math.max(56, titleBar().height),
          paddingLeft: pageInset(),
          paddingRight: Math.max(pageInset(), titleBar().right + 12),
        }}>
          <View class="flex-row flex-wrap items-center justify-between gap-x-2 gap-y-1">
            <Text role="header" class="text-xl font-semibold text-foreground">{titleOf(page())}</Text>
            <If when={page() !== "overview"}><ProtectionStatus /></If>
          </View>
        </View>
        <PageSheets.Provider value={registerPageSheet}>
          <If when={page() === "overview"}><PageContent><Overview /></PageContent></If>
          <If when={page() === "agents"}><PageContent><Agents /></PageContent></If>
          <If when={page() === "usage"}><PageContent><Usage cache={usageCache} /></PageContent></If>
          <If when={page() === "models"}><PageContent><Models /></PageContent></If>
          <If when={page() === "settings"}><PageContent><Settings /></PageContent></If>
        </PageSheets.Provider>
      </View></If>
      <WorkspaceDialog />
    </View>
  );
}

function setupDesktopWindow() {
  const win = currentWindow();
  const focus = () => void mainWindow.focus(win).catch(report);
  cleanup(Application.on("reopen", focus));
  cleanup(UrlScheme.on("open", ({ url }) => {
    if (url === "org.dstack.private-ai-proxy://oauth/return") focus();
  }));
  cleanup(win.on("closePress", () => {
    if (status() === "ready") void api.closeWindow?.().catch(report);
    else Application.quit();
  }));
  // A login launch may already have hidden the window before startup failed.
  effect(() => { if (status() === "failed") focus(); });
  return focus;
}

function App(props: { chat?: Chat }) {
  const focus = isWeb ? undefined : setupDesktopWindow();
  let dispose = initialize();
  cleanup(() => dispose());
  const retry = () => {
    dispose();
    dispose = retryConnection();
  };
  return (
    <View class="flex-1" classList={{ "bg-background": !windowMaterial() || status() !== "ready" }}>
      {/* A screen reader takes its voice from the page's language. */}
      <Head lang={t("language.tag")} />
      <If when={status() !== "ready" && !isWeb}><View desktop={{ windowDrag: true }} style={{ height: titleBar().height }} /></If>
      <If when={status() === "loading"}><View class="m-auto"><Brand /></View></If>
      <If when={status() === "failed"}><View class="m-auto"><Button label={t("shell.tryAgain")} onPress={retry} /></View></If>
      <If when={status() === "signIn"}><Login /></If>
      <If when={status() === "ready"}><Workspace focus={focus} chat={props.chat} /></If>
      <Notifications noField={page() !== "chat"} />
      <Choices />
    </View>
  );
}

/** Mounts the app. With `chat`, that is its first page. */
export function start(chat?: Chat) {
  if (chat) addChat();
  // The window without Chat keeps its look.
  windowMaterial.set(Boolean(chat) && (platform.os === "macos" || platform.os === "windows"));
  mount(() => <Window id="main" backdrop={windowMaterial() ? "sidebar" : undefined}>{() => <App chat={chat} />}</Window>);
}
