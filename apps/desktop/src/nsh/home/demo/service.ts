// The background service for previews and tests: sample data that answers like the real one. Nothing leaves the page.
import { Clipboard } from "nsh";
import { createDesktopApi, type Backend, type UiPlatform, type UiTransport } from "../../../shared/backends/create-api";
import {
  AGENTS, LOADING_STATE, SERVICE_TEXTS, SETTINGS_RESET_EVENT, STATE_EVENT, UNAVAILABLE_STATE,
  type AccountBalance, type AgentStatus, type AppState, type ConfidentialProfile, type ModelSummary, type Protection, type RequestActivity, type UiMethod, type UiRequests, type UiResponses,
} from "../../../shared/contracts";
import { AuthoredError } from "../../../shared/lib/error-message";
import { t } from "../../i18n";

export const SCENES = ["home", "off", "fault", "tool", "stopped", "idle", "chat", "first", "old"] as const;
/** `idle`: an account, and no tool yet. `chat`: somebody who only chats. `old`: who used the proxy before there was Chat. `first`: nobody and nothing yet. */
export type Scene = typeof SCENES[number];

const isNew = (scene: Scene) => scene === "chat" || scene === "first";

const now = () => Math.floor(Date.now() / 1000);
const VERSION = "0.18.0";
const TOKEN = "sk-pap-sample-0123456789abcdef";

const model = (id: string, name: string, input: number, output: number, contextLength: number, extra: Partial<ModelSummary> = {}): ModelSummary => ({
  id, name, kind: "chat", isTee: true, inputPricePerMillion: input, outputPricePerMillion: output, contextLength, maxOutputLength: 65_536,
  inputModalities: ["text"], outputModalities: ["text"], capabilities: ["tools", "reasoning"], supportedEndpoints: ["/v1/chat/completions"], ...extra,
});
const MODELS = [
  model("z-ai/glm-5.3", "GLM 5.3", 0.6, 2.2, 202_752),
  model("moonshotai/kimi-k3.1-pro", "Kimi K3.1 Pro", 0.9, 3.5, 1_048_576, { inputModalities: ["text", "image"] }),
  model("qwen/qwen4-35b-a3b", "Qwen4 35B A3B", 0.1, 0.4, 262_144, { inputModalities: ["text", "image"] }),
  model("deepseek/deepseek-v4", "DeepSeek V4", 0.4, 1.2, 163_840),
  model("openai/gpt-oss-120b", "GPT OSS 120B", 0.1, 0.5, 131_072),
];

const pick = <T>(list: readonly T[], index: number): T => {
  const found = list[index % list.length];
  if (found === undefined) throw new Error("The sample list is empty");
  return found;
};

type Text = keyof typeof SERVICE_TEXTS;
const phase = (name: Protection["phase"], title: Text, tone: Protection["tone"], operation: Protection["action"]["operation"], label: Text): Protection => ({
  phase: name, title: SERVICE_TEXTS[title], titleCode: { code: title }, tone,
  action: { operation, label: SERVICE_TEXTS[label], labelCode: { code: label }, enabled: true },
});
const PROTECTED = phase("protected", "protected", "success", "stop", "stopProtection");
const STOPPED = phase("notProtected", "notProtected", "neutral", "start", "startProtection");
const VERIFYING = phase("verifying", "verifying", "neutral", "stop", "cancelVerification");
const FAILED = phase("verificationFailed", "verificationFailed", "danger", "stop", "stopProtection");
/** The others, with the words of `Protection::of` in core/src/protection.rs. */
const OTHERS: Partial<Record<string, Protection>> = Object.fromEntries([
  phase("reconnecting", "reconnecting", "neutral", "stop", "cancelReconnection"),
  phase("verifyingConfiguration", "verifyingConfiguration", "neutral", "start", "startProtection"),
  phase("configurationVerified", "configurationVerified", "neutral", "start", "startProtection"),
  phase("apiKeyRequired", "apiKeyNeeded", "warning", "stop", "stopProtection"),
  phase("interrupted", "protectionInterrupted", "danger", "stop", "stopProtection"),
  phase("appUpdated", "restartRequired", "warning", "stop", "stopProtection"),
  phase("localApiUnavailable", "localApiUnavailable", "danger", "stop", "stopProtection"),
  { ...LOADING_STATE.protection },
].map((protection) => [protection.phase, protection]));
const NEW = phase("profileRequired", "notProtected", "neutral", "setUpProfile", "addProfile");

const CHECKS = ["Hardware attestation is genuine", "Attestation is bound to this session", "Service keys are current", "Published service configuration matches the attestation", "Private key stays inside the enclave", "Connection uses the attested key"]
  .map((title, index) => ({ id: `id-${index + 1}`, section: "identity", title, status: "pass" as const, detail: "" }));

const scope = { organizationId: "sample", organizationSlug: "sample", organization: "Alex Chen", workspace: "Personal", workspaceSlug: "sample", workspaceId: 1 };
const ACCOUNT: ConfidentialProfile = {
  id: "account", name: "Personal", provider: "redpill", remoteUrl: "https://rapid.api.redpill.ai", credentialSaved: true,
  auth: { kind: "oauth", accountId: "sample", accountName: "Alex Chen", scope, funding: "subscription" },
};
const OLD: ConfidentialProfile[] = [
  { id: "work", name: "Work key", provider: "redpill", remoteUrl: "https://rapid.api.redpill.ai", credentialSaved: true, auth: { kind: "apiKey" } },
  { id: "phala", name: "Side project", provider: "phala", remoteUrl: "https://rapid.inference.phala.com", credentialSaved: true, auth: { kind: "oauth", accountId: "sample", accountName: "Alex Chen", scope } },
  { id: "lab", name: "Lab server", provider: "custom", remoteUrl: "https://models.lab.example.com", credentialSaved: true, auth: { kind: "apiKey" } },
];

const FOLDERS: Record<string, string> = { "claude-code": "~/.claude/settings.json", codex: "~/.codex/config.toml", opencode: "~/.config/opencode/opencode.json" };
const toolsOf = (chosen: Scene): AgentStatus[] => AGENTS.map(({ id, name }) => {
  const recorded = !isNew(chosen) && chosen !== "idle" && (id === "claude-code" || id === "codex");
  const attention = chosen === "tool" && id === "codex";
  return {
    id, name, configPath: FOLDERS[id] ?? `~/.${id}`, installed: id in FOLDERS, recorded, connected: recorded && !attention, authorized: recorded && !attention,
    ...(attention && { attention: SERVICE_TEXTS.agentRoutingChanged, attentionCode: { code: "agentRoutingChanged" }, repairAction: "reconnect" as const }),
  };
});

const requests = (count: number): RequestActivity[] => Array.from({ length: count }, (_, index) => ({
  id: `request-${index}`, sessionId: "sample", method: "POST", path: "/v1/chat/completions", model: pick(MODELS, index % 3).id, status: 200, streamed: true, receiptId: `rcpt-sample-${index}`,
  verified: true, detail: "", at: now() - 90 - index * 1370, agent: index % 3 === 2 ? "codex" : "claude-code", leftDevice: true,
  inputTokens: 4200 + index * 713, outputTokens: 380 + index * 57, costUsd: 0.012 + index * 0.003,
}));

function stateOf(chosen: Scene): AppState {
  const fresh = isNew(chosen);
  const profiles = fresh ? [] : chosen === "old" ? OLD : [ACCOUNT];
  const protection = fresh ? NEW : chosen === "off" || chosen === "idle" ? STOPPED : chosen === "fault" ? FAILED : PROTECTED;
  return withProtection({
    ...LOADING_STATE, backendConnected: true, backendInstance: "sample", sequence: 1, clientKeyAvailable: true, apiKeySaved: !fresh, profiles, activeProfileId: profiles[0]?.id ?? "",
    catalog: fresh ? undefined : { revision: "sample", fetchedAt: now(), models: MODELS, removed: [] },
    configFiles: { ...LOADING_STATE.configFiles, configPath: "~/Library/Application Support/phala/config.toml" },
  }, protection);
}

/** Everything that follows from the state of protection, as the service would send it. */
function withProtection(state: AppState, protection: Protection): AppState {
  const on = protection.phase === "protected";
  const failed = protection.phase === "verificationFailed";
  return {
    ...state, protection, sequence: state.sequence + 1, sessionActive: on || failed, verificationFailed: failed,
    status: on ? "verified" : failed ? "error" : protection.phase === "verifying" ? "verifying" : "stopped",
    protectedSince: on ? now() - 4320 : undefined, proxyUrl: on || failed ? "http://127.0.0.1:4180/v1" : undefined,
    activity: on ? requests(12) : [],
    sessionUsage: on ? { ...LOADING_STATE.sessionUsage, requests: 42, inputTokens: 184_000, outputTokens: 23_400, costUsd: 0.84, protected: 42 } : LOADING_STATE.sessionUsage,
    checks: on ? CHECKS : failed ? [{ ...pick(CHECKS, 0), status: "fail" }] : [],
    identity: on ? { teeType: "tdx", trustLevel: "hardware_verified", keysetDigest: "sha256:sample", keysetNotAfter: now() + 86_400, source: { repoCommit: "sample" }, serving: "proxy", supportedE2eeVersions: [] } : undefined,
  };
}

const BALANCE: AccountBalance = { balanceUsd: "12.40", canTopUp: true, organizationId: "sample", grantedUsd: null, scope, usedPercent: 38, resetsAt: new Date(Date.now() + 3 * 86_400_000).toISOString(), planName: "Pro", subscriptionInactive: false, funding: null, overflowToCredits: null };
const elsewhere = async (): Promise<never> => { throw new AuthoredError(t("home.sampleOnly")); };

let scene: Scene = "home";
let state = stateOf(scene);
let tools = toolsOf(scene);
let preferences = { openAtLogin: true, backgroundAtLogin: true, connectOnLaunch: true };
let appearance: "system" | "light" | "dark" = "system";
let timer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Map<string, Set<(payload: never) => void>>();

function publish(next: AppState) {
  state = { ...next, sequence: state.sequence + 1, agentsRevision: state.agentsRevision + 1 };
  listeners.get(STATE_EVENT)?.forEach((listener) => listener(state as never));
  return state;
}

function start() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    tools = tools.map((tool) => ({ ...tool, connected: tool.recorded && !tool.attention }));
    publish(withProtection(state, PROTECTED));
  }, 1400);
  return publish(withProtection(state, VERIFYING));
}

function stop() {
  clearTimeout(timer);
  tools = tools.map((tool) => ({ ...tool, connected: false }));
  return publish(withProtection(state, STOPPED));
}

const day = (back: number) => new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10);

const answers: { [M in UiMethod]?: (params: UiRequests[M]) => UiResponses[M] } = {
  get_state: () => state,
  start_backend_service: () => publish(stateOf("home")),
  start, stop,
  activate_profile: ({ profileId }) => {
    publish({ ...state, activeProfileId: profileId });
    return state.sessionActive ? start() : state;
  },
  delete_profile: ({ profileId }) => publish({ ...state, profiles: state.profiles.filter(({ id }) => id !== profileId) }),
  save_configuration: ({ profile }) => publish(withProtection({
    ...state, activeProfileId: profile.id, catalog: { revision: "sample", fetchedAt: now(), models: MODELS, removed: [] },
    profiles: [...state.profiles.filter(({ id }) => id !== profile.id), { ...profile, auth: { kind: "apiKey" }, credentialSaved: true }],
  }, state.profiles.length ? state.protection : STOPPED)),
  list_agents: () => tools,
  get_agent_access: () => "authorized",
  set_agent_connection: ({ agentId, connect }) => {
    const on = state.protection.phase === "protected";
    tools = tools.map((tool) => tool.id === agentId ? { ...tool, recorded: connect, connected: connect && on, authorized: connect && on, attention: undefined, repairAction: undefined } : tool);
    return tools.find(({ id }) => id === agentId) ?? pick(tools, 0);
  },
  agent_service_running: () => false,
  get_client_key: () => TOKEN,
  rotate_client_key: () => TOKEN,
  get_appearance: () => appearance,
  set_appearance: (next) => { appearance = next.appearance; return null; },
  get_launch_preferences: () => preferences,
  set_launch_preference: ({ name, enabled }) => (preferences = { ...preferences, [name]: enabled }),
  get_notification_settings: () => ({ preferences: { enabled: true, gateway: true, localApi: true, verification: true }, permission: "granted", alertsEnabled: true }),
  list_listen_addresses: () => [{ address: "127.0.0.1", name: "localhost" }],
  get_account_balance: () => BALANCE,
  get_account_details: () => ({ auth: ACCOUNT.auth, workspaces: [{ id: 1, name: "Personal", isDefault: true }] }),
  get_usage_record: ({ recordId }) => requests(12).find(({ id }) => id === recordId) ?? pick(requests(1), 0),
  query_usage: ({ query }) => {
    const items = isNew(scene) ? [] : requests(12).filter((item) => (!query.agent || item.agent === query.agent) && (!query.model || item.model === query.model));
    const total = items.length * 31;
    return {
      items, nextCursor: null, agents: ["claude-code", "codex"], models: MODELS.slice(0, 3).map(({ id }) => id), series: [],
      summary: { ...LOADING_STATE.sessionUsage, requests: total, inputTokens: total * 6100, outputTokens: total * 720, costUsd: total * 0.021, protected: total },
      modelSeries: items.length ? Array.from({ length: 21 }, (_, index) => ({ day: day(index % 7), model: pick(MODELS, index % 3).id, requests: 12 + index % 5, tokens: 60_000 + (index * 37_000) % 190_000, costUsd: 0.2 + (index % 6) * 0.11 })) : [],
    };
  },
};

const platform: UiPlatform = {
  getAppVersion: async () => VERSION, setUpdateChannel: async (channel) => channel,
  prepareUpdate: async () => ({ enabled: true, systemManaged: false, packageManagerChannel: false, currentVersion: VERSION, channel: "stable", version: null, upgradeCommands: [] }),
  restartToUpdate: elsewhere, takeSupervisionNotice: async () => null, setCliRegistration: elsewhere,
  getCliRegistration: async () => ({ command: "phala-ai", executable: "", commandPath: "/usr/local/bin/phala-ai", installed: true, onPath: true, systemManaged: false }),
  stopAllAndQuit: async () => undefined, closeWindow: undefined, quit: undefined, relaunch: undefined,
  copyText: async (text) => void await Clipboard.writeText(text),
  selectProfileBackup: elsewhere, saveProfileExport: elsewhere, saveDiagnosticsExport: elsewhere, saveFile: undefined, readPdf: undefined, chatSignIn: undefined,
  requestNotificationPermission: async () => ({ permission: "granted", alertsEnabled: true }), openNotificationSettings: async () => undefined, revealSettingsFile: elsewhere,
  openAboutLink: elsewhere, openWebUi: elsewhere, openAgentWebsite: elsewhere, openApiKeyPage: elsewhere, openOrganization: elsewhere, openTopUp: elsewhere,
  presentAccountLogin: () => undefined,
};

/** What the preview opens with. `named`: a phase of protection, also one that the app does not know. Call it before the app is mounted. */
export function setScene(chosen: Scene, theme: typeof appearance, named?: string | null) {
  appearance = theme;
  scene = chosen;
  tools = toolsOf(scene);
  if (scene === "off") tools = tools.map((tool) => ({ ...tool, connected: false }));
  state = scene === "stopped" ? { ...UNAVAILABLE_STATE, profiles: [ACCOUNT], activeProfileId: ACCOUNT.id } : stateOf(scene);
  if (named) {
    const known = [PROTECTED, STOPPED, VERIFYING, FAILED, NEW].find((protection) => protection.phase === named) ?? OTHERS[named];
    state = withProtection(state, known ?? { ...PROTECTED, phase: named as Protection["phase"], title: "Something new", titleCode: undefined, tone: "neutral" });
  }
}

/** In place of the one in `native.ts`. */
export async function createBackend(): Promise<Backend> {
  const transport: UiTransport = {
    call: async (method, ...[params]) => {
      const answer = answers[method] as ((params: unknown) => UiResponses[typeof method]) | undefined;
      return answer ? answer(params) : elsewhere();
    },
    subscribe: (event, listener) => {
      if (event === SETTINGS_RESET_EVENT) return () => {};
      const all = listeners.get(event) ?? new Set();
      listeners.set(event, all.add(listener));
      return () => all.delete(listener);
    },
  };
  return {
    desktopApi: createDesktopApi(transport, platform), session: undefined,
    distributionCapabilities: { channel: "direct", nativeUpdates: true, cliRegistration: true, accountPortalLinks: true, sandboxHomeAccess: false, launchAtLogin: true, backgroundAtLogin: true, notifications: true, webUi: true },
  };
}
