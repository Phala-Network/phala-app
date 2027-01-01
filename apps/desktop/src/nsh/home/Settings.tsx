// All the settings of the app with Chat, in panes: a page on Windows and Linux, and on a Mac a window of its own, as other apps of these systems have it.
import { cleanup, effect, type JSX, untracked, View, windowSize } from "nsh";
import { currentWindow, Window } from "nsh/desktop";
import { CHAT_PANES, type ChatPane } from "../chat/SettingsSheet";
import { t as chatText } from "../chat/i18n";
import { BarTitle } from "../chat/ChatLayout";
import { t } from "../i18n";
import { mainWindow } from "../main-window";
import { PageContent } from "../pages/PageContent";
import { api, openPane, report, setPanel, settingsListed, type SettingsPane, settingsPane } from "../session";
import { Connections, FileNotices, WorkspaceDialog } from "../Settings";
import { SETTINGS_WINDOW } from "../settings-window";
import { General } from "../settings/General";
import { About, Advanced } from "../settings/Updates";
import { Button, icons, Muted, type Pane, PaneBack, Panes, PANES, panesFit } from "../ui";
import { Notifications, NoticeWindow, windowInUse } from "../ui/Notifications";

/** Those of Chat, and between and after them what only the app has. */
const PARTS: readonly Pane<SettingsPane>[] = [
  ...CHAT_PANES,
  { name: "connections", title: () => t("settings.connections"), icon: icons.network },
  { name: "advanced", title: () => t("updates.advanced"), icon: icons.monitor },
];

interface SettingsProps {
  /** The settings of Chat, once somebody is signed in and the chats are open. */
  chat: () => ((pane: ChatPane) => JSX.Element) | undefined;
  /** Chat waits for somebody to sign in, and not for the key to the chats. */
  signedOut: () => boolean;
  openChat: () => void;
}

/** The head of the page while one part is open without the others beside it. */
export function SettingsHeading(props: { width: number }) {
  const part = () => panesFit(props.width) || settingsListed() ? undefined : PARTS.find(({ name }) => name === settingsPane.value());
  return (
    <If when={part()} else={<BarTitle text={t("page.settings")} />}>
      {(open) => <><PaneBack label={chatText("settings.back")} onPress={() => settingsListed.set(true)} /><BarTitle text={open().title()} /></>}
    </If>
  );
}

/** The least the window of the settings takes: the names beside a part. */
const WINDOW_WIDTH = 640;

/** A component of its own: called in place, a part would be made anew when one of its sheets opens, which takes the sheet away again. */
function ChatPart(props: { settings: (pane: ChatPane) => JSX.Element; pane: ChatPane }) {
  return props.settings(props.pane);
}

/** `width`: of the place they are in. `inset`: beside a part, given what the column takes. */
export function SettingsPanes(props: SettingsProps & { width: number; inset: (column: number) => number; /** They are in a window of their own, without the sidebar of the app beside them. */ ownWindow?: boolean }) {
  const column = () => panesFit(props.width);
  const chatSettings = (pane: ChatPane) => (
    <If when={props.chat()} else={
      <View class="flex-row flex-wrap items-center gap-3">
        <Muted text={t(props.signedOut() ? "settings.chatSignedOut" : "settings.chatClosed")} />
        <Button label={t(props.signedOut() ? "shell.signIn" : "settings.openChat")} onPress={props.openChat} />
      </View>
    }>
      {(settings) => <Each of={[settings()]}>{(open) => <ChatPart settings={open()} pane={pane} />}</Each>}
    </If>
  );
  return (
    <Panes label={chatText("settings.panes")} panes={PARTS} toned={props.ownWindow} column={column()} value={settingsListed() && !column() ? undefined : settingsPane.value()}
      onChange={(name) => { if (name) openPane(name); else settingsListed.set(true); }} view={(name) => (
        <PageContent inset={props.inset(column() ? PANES : 0)}>
          <FileNotices />
          {name === "general" ? <General /> : name === "connections" ? <Connections /> : name === "advanced" ? <><Advanced bare /><About /></> : chatSettings(name)}
        </PageContent>
      )} />
  );
}

/** Opens the window with the settings, or brings it to the front. */
export function openSettings(props: SettingsProps) {
  const win = Window.open(() => <SettingsWindow {...props} />, {
    id: SETTINGS_WINDOW, title: t("page.settings"), titleBar: { style: "default" }, defaultSize: { width: 760, height: 640 }, minSize: { width: WINDOW_WIDTH, height: 400 },
    minimizable: false, maximizable: false, restoreBounds: true, closeOnPress: true,
  });
  windowInUse.set(SETTINGS_WINDOW);
  void mainWindow.focus(win).catch(report);
}

function SettingsWindow(props: SettingsProps) {
  const win = currentWindow();
  const follow = (shown: typeof win | null, place: string) => { if (shown) cleanup(shown.on("focusChange", ({ focused }) => { if (focused) windowInUse.set(place); })); };
  follow(win, SETTINGS_WINDOW);
  follow(Window.get("main"), "main");
  effect(() => win.set({ title: PARTS.find(({ name }) => name === settingsPane.value())?.title() }));
  cleanup(() => untracked(() => {
    windowInUse.set("main");
    setPanel("", "settings");
    // The app is in the menu bar alone again if the settings were all that showed.
    const main = Window.get("main")?.state();
    if (!main || (!main.visible && !main.minimized)) void api.closeWindow?.().catch(report);
  }));
  return (
    <NoticeWindow.Provider value={SETTINGS_WINDOW}>
      <View class="flex-1 bg-background">
        {/* A size kept from before can be smaller, and there is no way back to a list here. */}
        <SettingsPanes {...props} width={Math.max(WINDOW_WIDTH, windowSize().width)} inset={() => 24} ownWindow />
        <WorkspaceDialog />
        <Notifications noField />
      </View>
    </NoticeWindow.Provider>
  );
}
