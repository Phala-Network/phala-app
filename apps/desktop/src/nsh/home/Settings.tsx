// All the settings of the app with Chat, in panes: a page on Windows and Linux, and on a Mac a window of its own, as other apps of these systems have it.
import { cleanup, effect, type JSX, Text, untracked, View } from "nsh";
import { Tab, Tabs } from "nsh/base";
import { currentWindow, Window } from "nsh/desktop";
import { t } from "../i18n";
import { mainWindow } from "../main-window";
import { PageContent } from "../pages/PageContent";
import { api, report, setPanel, settingsPane } from "../session";
import { Connections, FileNotices, WorkspaceDialog } from "../Settings";
import { SETTINGS_WINDOW } from "../settings-window";
import { General } from "../settings/General";
import { About, Advanced } from "../settings/Updates";
import { Button, Icon, icons, LIT_PLACE, Muted } from "../ui";
import { Notifications, NoticeWindow, windowInUse } from "../ui/Notifications";

const PANES = [
  { name: "general", title: () => t("general.title"), icon: icons.settings },
  { name: "chat", title: () => t("page.chat"), icon: icons.messageCircle },
  { name: "connections", title: () => t("settings.connections"), icon: icons.network },
  { name: "advanced", title: () => t("updates.advanced"), icon: icons.monitor },
] as const;

interface SettingsProps {
  /** The settings of Chat, once somebody is signed in and the chats are open. */
  chat: () => (() => JSX.Element) | undefined;
  /** Chat waits for somebody to sign in, and not for the key to the chats. */
  signedOut: () => boolean;
  openChat: () => void;
}

export function SettingsPanes(props: SettingsProps & { inset: number; centered?: boolean }) {
  return (
    <View class="min-h-0 flex-1">
      <View class="border-b border-border" style={{ paddingLeft: props.inset - 12, paddingRight: props.inset - 12 }}>
        <Tabs accessibilityLabel={t("settings.panes")} class="flex-row" classList={{ "justify-center": Boolean(props.centered) }}>
          <Each of={PANES} key={({ name }) => name}>
            {(pane) => (
              <Tab selected={settingsPane.value() === pane().name} onPress={() => settingsPane.set(pane().name)}
                class={`group h-11 pointer-coarse:h-(--touch) min-w-0 shrink flex-row items-center gap-2 border-b-2 border-transparent px-3 selected:border-foreground ${LIT_PLACE} focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring`}>
                <View class="hidden sm:flex"><Icon source={pane().icon} muted={settingsPane.value() !== pane().name} /></View>
                <Text class="min-w-0 truncate text-sm text-muted-foreground group-selected:font-medium group-selected:text-foreground">{pane().title()}</Text>
              </Tab>
            )}
          </Each>
        </Tabs>
      </View>
      {/* Each starts at its top. */}
      <Each of={[settingsPane.value()]}>
        {(pane) => (
          <PageContent inset={props.inset}>
            <FileNotices />
            <If when={pane() === "general"}><General bare /></If>
            <If when={pane() === "chat"}>
              <If when={props.chat()} else={
                <View class="flex-row flex-wrap items-center gap-3">
                  <Muted text={t(props.signedOut() ? "settings.chatSignedOut" : "settings.chatClosed")} />
                  <Button label={t(props.signedOut() ? "shell.signIn" : "settings.openChat")} onPress={props.openChat} />
                </View>
              }>
                {(settings) => <>{settings()()}</>}
              </If>
            </If>
            <If when={pane() === "connections"}><Connections bare /></If>
            <If when={pane() === "advanced"}><Advanced bare /><About /></If>
          </PageContent>
        )}
      </Each>
    </View>
  );
}

/** Opens the window with the settings, or brings it to the front. */
export function openSettings(props: SettingsProps) {
  const win = Window.open(() => <SettingsWindow {...props} />, {
    id: SETTINGS_WINDOW, title: t("page.settings"), titleBar: { style: "default" }, defaultSize: { width: 680, height: 640 }, minSize: { width: 560, height: 400 },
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
  effect(() => win.set({ title: PANES.find(({ name }) => name === settingsPane.value())?.title() }));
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
        <SettingsPanes {...props} inset={24} centered />
        <WorkspaceDialog />
        <Notifications noField />
      </View>
    </NoticeWindow.Provider>
  );
}
