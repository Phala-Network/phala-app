import { cleanup, effect, keymap, platform, signal } from "nsh";
import { Menu, Tray, type MenuItem } from "nsh/desktop";
import protectedIcon from "../../assets/tray/protected.svg";
import idleIcon from "../../assets/tray/unprotected.svg";
import protectedLinuxIcon from "../../assets/tray/protected-linux.png";
import idleLinuxIcon from "../../assets/tray/unprotected-linux.png";
import { AuthoredError } from "../shared/lib/error-message";
import { api, applyState, capabilities, navigate, notify, pages, panelPlace, protectionPending, section, settingsApart, settingsPane, state, titleOf, toggleProtection, type Destination, type Page } from "./session";
import { ask } from "./confirm";
import type { Chat } from "./shell";
import { agentsView, setConnection } from "./pages/agents";
import { checkForUpdates, checks, ready, restartable, restartToUpdate, updates } from "./settings/update-state";
import { errorText, serviceText, t } from "./i18n";

const PRODUCT = "Phala";

function trayIcon(protectedNow: boolean) {
  if (platform.os === "linux") return protectedNow ? protectedLinuxIcon : idleLinuxIcon;
  // NSH tints SVG templates with the menu bar or taskbar text color.
  return protectedNow ? protectedIcon : idleIcon;
}

/** Install the desktop tray and macOS application menus for this workspace. */
export function DesktopMenus(focus: () => void, request: (target: Destination | Page) => void, chat?: Pick<Chat, "menu" | "tray">) {
  /** A tray or menu action that failed shows the window, which reports it. */
  function fail(title: string, error: unknown) {
    focus();
    notify(`${title} · ${errorText(error)}`, "danger");
  }

  function run(title: string, action: () => Promise<unknown>) {
    void action().catch((error: unknown) => fail(title, error));
  }

  let stopping = false;
  async function confirmStopAll() {
    focus();
    if (stopping) return;
    stopping = true;
    try {
      const access = await api.getAgentAccess().catch(() => undefined);
      const confirmed = await ask({
        title: t("menus.stopTitle"),
        message: access === "authorized"
          ? t("menus.stopTextAgents")
          : t("menus.stopText"),
        confirmLabel: t("menus.stopConfirm"),
        destructive: true,
      });
      if (confirmed) await api.stopAllAndQuit();
    } finally {
      stopping = false;
    }
  }

  function show(target: Destination | Page) {
    // An editor that is open there stays, and what was asked for waits for it.
    if (settingsApart() && (target === "settings" || (section() && panelPlace() === "settings"))) navigate("settings");
    else focus();
    request(target);
  }
  const openAtLogin = signal<boolean | undefined>(undefined);
  if (capabilities.launchAtLogin) {
    api.getLaunchPreferences().then((preferences) => openAtLogin.update((current) => current ?? preferences.openAtLogin), () => undefined);
    cleanup(api.onLaunchPreferencesChange((preferences) => openAtLogin.set(preferences.openAtLogin)));
  }
  // The newer backend keeps protecting while this client waits for a restart: keep the last known icon.
  let protectedShown = false;

  // Informational, so it shows inline instead of in an alert (HIG Alerts).
  if (capabilities.backgroundAtLogin) {
    void api.takeSupervisionNotice().then((message) => { if (message) notify(message, "neutral"); }, () => undefined);
  }

  const protectionItem = (): MenuItem => {
    const { action } = state().protection;
    return {
      label: serviceText(action.label),
      disabled: protectionPending() || !action.enabled,
      onSelect: () => {
        if (action.operation === "setUpProfile") show("profile-setup");
        else run(t("menus.protectionFailed"), toggleProtection);
      },
    };
  };
  const copyEndpoint = (): MenuItem => ({
    label: t("menus.copyEndpoint"),
    disabled: !state().proxyUrl,
    onSelect: () => run(t("menus.copyEndpointFailed"), async () => {
      const endpoint = state().proxyUrl;
      if (!endpoint) throw new AuthoredError(t("menus.localApiUnavailable"));
      await api.copyText(endpoint);
    }),
  });
  const copyToken = (): MenuItem => ({
    label: t("menus.copyToken"),
    disabled: state().clientKeyAvailable === false || state().backendConnected === false,
    onSelect: () => run(t("menus.copyTokenFailed"), async () => {
      const key = await api.getClientKey();
      if (!key) throw new AuthoredError(t("menus.tokenUnavailable"));
      await api.copyText(key, true);
    }),
  });
  const restart = (): MenuItem | false => {
    const version = updates.info()?.version;
    return ready() && restartable() && !!version && {
      label: t("menus.restart"),
      onSelect: () => run(t("menus.restartFailed"), () => restartToUpdate(version)),
    };
  };
  const stopAll = (): MenuItem => ({ label: t("menus.stopAll"), onSelect: () => run(t("menus.stopFailed"), confirmStopAll) });

  const chatEntry = chat?.tray(() => show("chat"));
  effect(() => {
    const current = state();
    const protection = current.protection;
    protectedShown = protection.phase === "protected" || (protection.phase === "appUpdated" && protectedShown);
    const profiles = current.profiles;
    const listedAgents = agentsView.agents().filter((agent) => agent.installed || agent.recorded);
    const update = restart();
    Tray.set({
      icon: trayIcon(protectedShown),
      tooltip: `${PRODUCT} – ${serviceText(protection.title)}`,
      // Windows opens a notification area app's window on a left click; macOS and Linux show the menu.
      ...(platform.os === "windows" ? { onClick: focus } : {}),
      menu: [
        update,
        update && { type: "separator" },
        { label: serviceText(protection.title), disabled: true },
        protectionItem(),
        { type: "separator" },
        chatEntry?.(),
        { label: t("menus.open", { app: PRODUCT }), onSelect: focus },
        { label: t("menus.settings"), onSelect: () => show("settings") },
        { type: "separator" },
        copyEndpoint(),
        copyToken(),
        { type: "separator" },
        {
          label: t("common.profiles"),
          disabled: protection.phase === "starting",
          submenu: [
            ...profiles.map((profile): MenuItem => ({
              label: profile.name,
              checked: profile.id === current.activeProfileId,
              disabled: current.status === "verifying" || !profile.credentialSaved,
              onSelect: () => run(t("menus.switchFailed"), () => applyState(api.activateProfile(profile.id))),
            })),
            profiles.length > 0 && { type: "separator" },
            { label: profiles.length ? t("menus.manageProfiles") : t("common.addProfile"), onSelect: () => show(profiles.length ? "profiles" : "profile-setup") },
          ],
        },
        {
          label: t("common.agents"),
          // Only detected agents, and connected ones whose folder is gone; Manage Agents… shows all.
          submenu: [
            ...listedAgents.map((agent): MenuItem => ({
              label: agent.attention || agent.error ? t("menus.agentAttention", { agent: agent.name }) : agent.name,
              checked: agent.recorded,
              disabled: agentsView.locked() || agent.id in agentsView.pending() || (!agent.recorded && !!agent.error),
              onSelect: () => void setConnection(agent, !agent.recorded, focus),
            })),
            listedAgents.length > 0 && { type: "separator" },
            { label: t("menus.manageAgents"), onSelect: () => show("agents") },
          ],
        },
        openAtLogin() !== undefined && { type: "separator" },
        openAtLogin() !== undefined && {
          label: t("menus.openAtLogin"),
          checked: openAtLogin(),
          onSelect: () => run(t("menus.openAtLoginFailed"), async () => {
            const next = !openAtLogin();
            openAtLogin.set((await api.setLaunchPreference("openAtLogin", next)).openAtLogin);
          }),
        },
        { type: "separator" },
        { label: t("menus.quit", { app: PRODUCT }), onSelect: () => run(t("menus.quitFailed"), async () => api.quit?.()) },
        stopAll(),
      ],
    });
  });
  cleanup(() => Tray.set(null));

  // macOS registers these shortcuts through its menu bar.
  if (platform.os !== "macos") {
    keymap.bind("mod+,", () => show("settings"));
    pages.forEach((target, index) => keymap.bind(`mod+${index + 1}`, () => show(target)));
    return;
  }
  const page = (target: Page, key: number): MenuItem => ({ label: titleOf(target), shortcut: `mod+${key}`, onSelect: () => show(target) });
  effect(() => {
    Menu.setApplicationMenu([
      {
        label: PRODUCT,
        submenu: [
          { role: "about" },
          checks() && { label: t("menus.checkUpdates"), onSelect: () => { settingsPane.set("advanced"); show("settings"); void checkForUpdates(); } },
          { type: "separator" },
          { label: t("menus.settings"), shortcut: "mod+,", onSelect: () => show("settings") },
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "showAll" },
          { type: "separator" },
          stopAll(),
          { role: "quit" },
        ],
      },
      {
        label: t("menus.view"),
        submenu: [chat && { label: titleOf("chat"), onSelect: () => show("chat") }, ...pages.map((target, index) => page(target, index + 1)), { type: "separator" }, { role: "toggleFullScreen" }],
      },
      chat?.menu(() => show("chat")),
      {
        label: t("menus.protection"),
        submenu: [
          protectionItem(),
          { type: "separator" },
          { label: t("menus.profiles"), onSelect: () => show(state().profiles.length ? "profiles" : "profile-setup") },
          { type: "separator" },
          copyEndpoint(),
          copyToken(),
        ],
      },
      { label: t("menus.window"), submenu: [{ role: "minimize" }, { role: "zoom" }, { type: "separator" }, { role: "close" }] },
      {
        label: t("menus.help"),
        submenu: [
          { label: t("menus.appHelp", { app: PRODUCT }), onSelect: () => run(t("menus.linkFailed"), () => api.openAboutLink("documentation")) },
          { label: "GitHub", onSelect: () => run(t("menus.linkFailed"), () => api.openAboutLink("github")) },
        ],
      },
    ]);
  });
  cleanup(() => Menu.setApplicationMenu(null));
}
