import { platform as device } from "nsh";
import { Application, Window } from "nsh/desktop";
import { mainWindow } from "./main-window";
import { mayQuit } from "./quit";
import { SETTINGS_WINDOW } from "./settings-window";
import { ServiceError } from "../shared/lib/error-message";
let PapHost: typeof import("pap-host").PapHost;
import { createDesktopApi, type Backend, type UiPlatform, type UiTransport } from "../shared/backends/create-api";
import { UNAVAILABLE_STATE } from "../shared/contracts";
import type { LoginPresentation, DownloadEvent, TextCode, UiEvent, UiEventPayloads } from "../shared/contracts";

async function invoke<T>(method: string, params: object = {}): Promise<T> {
  const reply: { result: T } | { error: { message: string; messageCode?: TextCode } } = JSON.parse(await PapHost.call(method, JSON.stringify(params)));
  if ("error" in reply) throw new ServiceError(reply.error.message, reply.error.messageCode);
  return reply.result;
}

type Message = { [E in UiEvent]: { event: E; payload: UiEventPayloads[E] } }[UiEvent];

function eventStream(onProgress: (event: DownloadEvent) => void): UiTransport["subscribe"] {
  const listeners = new Set<(message: Message) => void>();
  let running = false;
  async function next() {
    running = true;
    try {
      // The app root is an invisible host. Only the workspace window and that of the settings own focus.
      const background = Window.get("main")?.state()?.focused === false && !Window.get(SETTINGS_WINDOW)?.state()?.focused;
      const messages: (Message | { event: "pap://download"; payload: DownloadEvent })[] = JSON.parse(await PapHost.drainEvents(background));
      for (const message of messages) {
        if (message.event === "pap://download") onProgress(message.payload);
        else for (const listener of listeners) listener(message);
      }
    } catch {
      for (const listener of listeners) listener({ event: "pap://state", payload: UNAVAILABLE_STATE });
    } finally {
      running = listeners.size > 0;
      if (running) setTimeout(next, 250);
    }
  }
  return <E extends UiEvent>(event: E, listener: (payload: UiEventPayloads[E]) => void) => {
    const receive = (message: Message) => {
      if (message.event === event) listener(message.payload as UiEventPayloads[E]);
    };
    listeners.add(receive);
    if (!running) void next();
    return () => listeners.delete(receive);
  };
}

export async function createBackend(): Promise<Backend> {
  ({ PapHost } = await import("pap-host"));
  let download: ((event: DownloadEvent) => void) | undefined;
  async function closeWindow() {
    const win = Window.get("main");
    if (!win) return;
    await mainWindow.close(
      win,
      () => invoke<boolean>("tray_available"),
      device.os === "macos" && !Window.get(SETTINGS_WINDOW) ? (visible) => PapHost.setDockVisible(visible) : undefined,
    );
  }
  if (await invoke<boolean>("started_at_login") && !mainWindow.requested()) await closeWindow();
  // A quit by the system or the Quit role gets the host's bounded cleanup (NSH allows it 200 ms).
  const stopQuit = Application.on("quit", () => invoke<void>("prepare_exit").catch(() => undefined));
  const subscribe = eventStream((event) => download?.(event));
  const transport: UiTransport = { call: (method, ...[params]) => invoke(method, params), subscribe };
  const short = await invoke<{ phala: boolean; redpill: boolean }>("chat_short_tokens");
  let phalaLogin: string | undefined;
  const platform: UiPlatform = {
    getAppVersion: () => invoke("get_app_version"),
    setUpdateChannel: (channel) => invoke("set_update_channel", { channel }),
    prepareUpdate: async (onDownload) => {
      download = onDownload;
      try {
        return await invoke("prepare_update");
      } finally {
        download = undefined;
      }
    },
    restartToUpdate: (version) => invoke("restart_to_update", { version }),
    getCliRegistration: () => invoke("get_cli_registration"),
    setCliRegistration: (installed) => invoke("set_cli_registration", { installed }),
    takeSupervisionNotice: () => invoke("take_supervision_notice"),
    // The host exits once the background service has stopped.
    stopAllAndQuit: async () => { if (await mayQuit()) await invoke("stop_all_and_quit"); },
    closeWindow,
    // The app's own Quit lets the host finish its full cleanup before it exits.
    quit: async () => { if (await mayQuit()) await invoke("quit_app"); },
    relaunch: () => invoke("relaunch_app"),
    copyText: (text, secret = false) => invoke("copy_text", { text, secret }),
    selectProfileBackup: () => invoke("select_profile_backup"),
    saveProfileExport: () => invoke("export_profiles"),
    saveDiagnosticsExport: () => invoke("export_diagnostics"),
    saveFile: (name, content) => PapHost.saveFile(name, typeof content === "string" ? new TextEncoder().encode(content) : content),
    readPdf: (file, room) => PapHost.readPdf(file, room),
    shrinkPicture: (file, side) => PapHost.shrinkPicture(file, side),
    chatSignIn: {
      retryRevocations: short.phala || short.redpill,
      ...short.phala && {
        async beginAccountLogin(profile) {
          if (profile.provider !== "phala") return invoke<LoginPresentation>("begin_account_login", { profile });
          const login = await invoke<LoginPresentation>("chat_begin_phala", { profile });
          phalaLogin = login.id;
          return login;
        },
        pollAccountLogin: (id) => invoke(id === phalaLogin ? "chat_poll_phala" : "poll_account_login", { id }),
      },
      finish: (login) => invoke("chat_sign_in", login),
      cancel: (id) => invoke("chat_cancel_sign_in", { id }),
      payers: () => invoke("chat_payers"),
      usePayer: (payer) => invoke("chat_use_payer", { payer }),
      removePayer: (payer) => invoke("chat_remove_payer", { payer }),
      balance: (payer) => invoke("chat_balance", { payer }),
      endKeys: () => invoke("chat_end_keys"),
      signOut: () => invoke("chat_sign_out"),
    },
    requestNotificationPermission: () => invoke("request_notification_permission"),
    openNotificationSettings: () => invoke("open_notification_settings"),
    revealSettingsFile: () => invoke("reveal_settings_file"),
    openAboutLink: (target) => invoke("open_about_link", { target }),
    openWebUi: () => invoke("open_web_ui"),
    openAgentWebsite: (agentId) => invoke("open_agent_website", { agentId }),
    openApiKeyPage: (provider) => invoke("open_api_key_page", { provider }),
    presentAccountLogin: () => undefined,
    openOrganization: (organizationSlug) => invoke("open_organization", { organizationSlug }),
    openTopUp: (provider, scopeSlug) => invoke("open_top_up", { provider, scopeSlug }),
  };
  return {
    desktopApi: createDesktopApi(transport, platform),
    distributionCapabilities: JSON.parse(PapHost.distribution()),
    session: undefined,
    dispose() {
      stopQuit();
    },
  };
}
