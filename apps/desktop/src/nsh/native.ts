import { platform as device } from "nsh";
import { Application, Window } from "nsh/desktop";
import { mainWindow } from "./main-window";
import { AuthoredError } from "../shared/lib/error-message";
let PapHost: typeof import("pap-host").PapHost;
let Microphone: UiPlatform["microphone"];
import { createDesktopApi, type Backend, type UiPlatform, type UiTransport } from "../shared/backends/create-api";
import { UNAVAILABLE_STATE } from "../shared/contracts";
import type { DownloadEvent, UiEvent, UiEventPayloads } from "../shared/contracts";

async function invoke<T>(method: string, params: object = {}): Promise<T> {
  const reply: { result: T } | { error: { message: string } } = JSON.parse(await PapHost.call(method, JSON.stringify(params)));
  if ("error" in reply) throw new AuthoredError(reply.error.message);
  return reply.result;
}

type Message = { [E in UiEvent]: { event: E; payload: UiEventPayloads[E] } }[UiEvent];

function eventStream(onProgress: (event: DownloadEvent) => void): UiTransport["subscribe"] {
  const listeners = new Set<(message: Message) => void>();
  let running = false;
  async function next() {
    running = true;
    try {
      // The app root is an invisible host. Only the workspace window owns focus.
      const background = Window.get("main")?.state()?.focused === false;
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
  // The host of macOS has no microphone.
  const host: Pick<typeof import("pap-host"), "PapHost"> & { Microphone?: UiPlatform["microphone"] } = await import("pap-host");
  ({ PapHost, Microphone } = host);
  let download: ((event: DownloadEvent) => void) | undefined;
  async function closeWindow() {
    const win = Window.get("main");
    if (!win) return;
    await mainWindow.close(
      win,
      () => invoke<boolean>("tray_available"),
      device.os === "macos" ? (visible) => PapHost.setDockVisible(visible) : undefined,
    );
  }
  if (await invoke<boolean>("started_at_login") && !mainWindow.requested()) await closeWindow();
  // A quit by the system or the Quit role gets the host's bounded cleanup (NSH allows it 200 ms).
  const stopQuit = Application.on("quit", () => invoke<void>("prepare_exit").catch(() => undefined));
  const subscribe = eventStream((event) => download?.(event));
  const transport: UiTransport = { call: (method, ...[params]) => invoke(method, params), subscribe };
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
    stopAllAndQuit: () => invoke("stop_all_and_quit"),
    closeWindow,
    // The app's own Quit lets the host finish its full cleanup before it exits.
    quit: () => invoke("quit_app"),
    relaunch: () => invoke("relaunch_app"),
    copyText: (text, secret = false) => invoke("copy_text", { text, secret }),
    selectProfileBackup: () => invoke("select_profile_backup"),
    saveProfileExport: () => invoke("export_profiles"),
    saveDiagnosticsExport: () => invoke("export_diagnostics"),
    saveFile: (name, content) => invoke("save_file", { name, content }),
    readPdf: (file, room) => PapHost.readPdf(file, room),
    microphone: Microphone,
    sealedValues: {
      open: (account) => invoke("sealed_values_open", { account }),
      set: (account, key, data) => invoke("sealed_values_set", { account, key, data }),
      remove: (account, key) => invoke("sealed_values_remove", { account, key }),
      clear: (account) => invoke("sealed_values_clear", { account }),
    },
    chatSignIn: {
      finish: (id, profile, workspaceId) => invoke("chat_sign_in", { id, profile, workspaceId }),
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
