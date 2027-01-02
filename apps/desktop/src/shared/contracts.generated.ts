// Generated from the Rust contracts by `npm run generate:contracts`. Do not edit.

/**
 * A code and its values as the API carries them. The code is not an enum:
 * a newer service may send one this build does not have.
 */
export type TextCode = { code: string, values?: { [key in string]: string }, };
/**
 * `AppState` as the management API answers and publishes it: the state and
 * the [`Protection`] it presents. Every state-returning command answers one
 * and every state event carries one, each built from its state with `From`,
 * so none can carry a presentation of another state.
 */
export type AppState = { protection: Protection,
/**
 * The backend process whose state this is (its `/api/version` instance).
 */
backendInstance?: string,
/**
 * Increases with every state the backend instance publishes, so a client
 * that receives states from events and command results keeps the newest.
 */
sequence: number, clientKeyRevision: number, clientKeyAvailable?: boolean,
/**
 * Client connection state; the backend leaves this unset. `false`
 * without an `error` while the client is still starting the backend.
 */
backendConnected?: boolean,
/**
 * Client state; the backend leaves this unset. `true` once a newer
 * backend of this installation answers: the client must restart.
 */
appOutdated?: boolean, wakeMonitorAvailable?: boolean, status: VerificationStatus,
/**
 * True while Settings is verifying a candidate configuration without
 * opening the forwarding session or turning protection on.
 */
configurationVerification: boolean, remoteUrl?: string,
/**
 * The stable local endpoint agents use; present only while it is bound.
 */
proxyUrl?: string, identity?: ServiceIdentity, checks: Array<VerificationCheck>, activity: Array<RequestActivity>,
/**
 * Stable id and complete persisted totals for the current protection run.
 */
sessionId?: string,
/**
 * Unix seconds when this user protection session began.
 */
protectedSince?: number, reconnecting: boolean,
/**
 * The last verification reached a verdict other than VERIFIED: the
 * service answered but did not pass. `checks` and `error` say why, and a
 * retry keeps them until its own result replaces them.
 */
verificationFailed: boolean,
/**
 * User protection session, independent of the current verified transport.
 */
sessionActive: boolean, sessionUsage: UsageSummary,
/**
 * Changes only when persisted usage changes; renderer queries can depend
 * on this instead of the bounded activity preview.
 */
usageRevision: number,
/**
 * The configuration the next start (window or tray toggle) will use.
 */
config: StartConfig, profiles: Array<ConfidentialProfile>, activeProfileId: string, localApi: ListenConfig, apiKeySaved: boolean,
/**
 * The most recently verified catalog. A stopped gateway may retain it for
 * agent projection and readiness state; the proxy still requires a live
 * verified session before forwarding.
 */
catalog?: CatalogSummary, webUi: WebUiStatus, configFiles: ConfigFiles,
/**
 * Changes whenever the agents the backend reports change.
 */
agentsRevision: number, progress?: string, progressCode?: TextCode, endpointError?: string, endpointErrorCode?: TextCode, error?: string, errorCode?: TextCode, };
/**
 * The verifier's state. `Verifying` lasts until the service identity and
 * the catalog are both in.
 */
export type VerificationStatus = "stopped" | "verifying" | "verified" | "error";
export type Protection = { phase: ProtectionPhase, title: string, titleCode?: TextCode, tone: Tone, action: ProtectionAction, };
/**
 * What protection is doing, as the user sees it.
 */
export type ProtectionPhase = "starting" | "reconnecting" | "appUpdated" | "localApiUnavailable" | "verifyingConfiguration" | "verifying" | "verificationFailed" | "interrupted" | "profileRequired" | "notProtected" | "configurationVerified" | "apiKeyRequired" | "protected";
export type ProtectionAction = { operation: ProtectionOperation, label: string, labelCode?: TextCode, enabled: boolean, };
/**
 * What the protection switch and the tray's protection item do.
 */
export type ProtectionOperation = "start" | "stop" | "setUpProfile";
export type Tone = "success" | "warning" | "danger" | "neutral";
export type VerificationCheck = { id: string, section: string, title: string, status: "pass" | "fail" | "skip" | "info", detail: string,
/**
 * A passed check's caveat, such as a TCB status that needs attention.
 */
warning?: string, };
export type ServiceIdentity = { teeType: string, trustLevel: string, keysetDigest: string, keysetNotAfter: number, tlsSpki?: string, source: SourceProvenance, serving: string, supportedE2eeVersions: Array<string>, };
export type SourceProvenance = { repoUrl?: string, repoCommit?: string, imageDigest?: string, };
/**
 * Why response delivery ended early. The values are stored in the usage
 * database, with revocation taking precedence when both causes are reported.
 */
export type ResponseInterruption = "clientCancelled" | "protectionRevoked";
/**
 * One request seen by the local proxy: forwarded through the verifier (with
 * its receipt verdict) or answered locally (rejected before any receipt).
 */
export type RequestActivity = { id: string, sessionId: string, method: string, path: string, model?: string, status: number, streamed: boolean, receiptId?: string, verified: boolean | null, responseInterruption?: ResponseInterruption, detail: string, at: number,
/**
 * The connected agent that sent it, when it presented a token.
 */
agent?: string,
/**
 * Whether the verifier applied its ACI policy to the body before
 * forwarding; the receipt binds those bytes, not the agent's original.
 */
localPolicyApplied?: boolean,
/**
 * Whether the receipt records a service-side rewrite of the request.
 */
rewritten?: boolean,
/**
 * False means the request was rejected by the local proxy before any
 * bytes left the device.
 */
leftDevice: boolean, inputTokens?: number, outputTokens?: number, cacheReadTokens?: number, cacheWriteTokens?: number, costUsd?: number,
/**
 * Images an image generation returned, as billed.
 */
imageCount?: number,
/**
 * Billed seconds of audio a transcription reported.
 */
audioSeconds?: number,
/**
 * Unicode scalar characters billed by speech synthesis, from the signed receipt.
 */
speechCharacters?: number, };
export type UsageSummary = { requests: number, inputTokens: number, outputTokens: number, cacheReadTokens: number, cacheWriteTokens: number, imageCount: number, audioSeconds: number, speechCharacters: number, costUsd: number, protected: number, blockedLocally: number, failedProof: number, };
export type CatalogSummary = { revision: string, fetchedAt: number, models: Array<ModelSummary>,
/**
 * Ids served by an earlier refresh that the service no longer lists.
 */
removed: Array<string>, };
export type ModelSummary = { id: string, name: string,
/**
 * The Local API paths that serve the model.
 */
supportedEndpoints?: Array<string>, contextLength?: number, maxOutputLength?: number, isTee?: boolean,
/**
 * The service marks the model uncensored.
 */
uncensored?: boolean, inputPricePerMillion?: number, outputPricePerMillion?: number, cacheReadPricePerMillion?: number, cacheWritePricePerMillion?: number,
/**
 * USD per generated image, for image models.
 */
imagePrice?: number,
/**
 * USD per second of input audio, for transcription models.
 */
audioPricePerSecond?: number,
/**
 * USD per generated speech character.
 */
speechPricePerCharacter?: number, kind: ModelKind, inputModalities: Array<string>, outputModalities: Array<string>, capabilities: Array<string>, description?: string,
/**
 * When the service retires the model, in Unix seconds.
 */
deprecationDate?: number, };
/**
 * What a model returns, and so the endpoint that calls it; derived from its
 * output modalities in the order the RedPill web catalog uses.
 */
export type ModelKind = "chat" | "image" | "transcription" | "embeddings" | "decisions" | "speech" | "rerank";
export type ServiceProvider = "phala" | "redpill" | "custom";
/**
 * A provider as the profile editor presents it.
 */
export type ServiceProviderInfo = { id: ServiceProvider, label: string, presetUrl: string | null, keyLabel: string, accountLogin: boolean, workspaces: boolean, };
export type ProfileAuth = { "kind": "apiKey" } | { "kind": "oauth", accountId: string, accountName?: string, images?: AccountImages, scope?: AccountScope, funding?: AccountFunding,
/**
 * Whether a subscription key bills the account balance beyond the plan.
 */
overflowToCredits?: boolean, };
export type AccountImages = { user: string | null, organization: string | null, };
export type AccountScope = { organizationId?: string | null, organizationSlug?: string | null, organization: string | null, workspace: string | null, workspaceSlug?: string | null, workspaceId: number | null, };
export type ConfidentialProfile = { id: string, credentialRef?: string, name: string, provider: ServiceProvider, remoteUrl: string, auth: ProfileAuth,
/**
 * Non-secret presence metadata, independent of verification history.
 */
credentialSaved: boolean, verifiedAt?: number, };
export type ConfidentialProfileInput = { id: string, name: string, provider: ServiceProvider, remoteUrl: string, };
export type AccountWorkspace = { id: number, name: string, isDefault: boolean, };
export type AccountLoginDetails = { auth: ProfileAuth, workspaces: Array<AccountWorkspace>, };
export type AccountFunding = "credits" | "subscription";
export type AccountBalance = { balanceUsd: string | null, canTopUp: boolean, organizationId: string | null, grantedUsd: string | null, scope: AccountScope, usedPercent: number | null, resetsAt: string | null, planName: string | null,
/**
 * Whether the plan has lapsed; absent when the account does not report it.
 */
subscriptionInactive?: boolean | null,
/**
 * The key's billing method as the account reports it; `None` when unknown.
 */
funding: AccountFunding | null,
/**
 * Whether the subscription key bills the balance beyond the plan, when reported.
 */
overflowToCredits: boolean | null, };
export type AccountBalanceTarget = { "kind": "login", id: string, } | { "kind": "profile", profileId: string, };
export type LoginPresentation = { id: string, url: string, userCode: string | null, };
export type StartConfig = { remoteUrl: string, };
/**
 * A TCP listener shared by the Local API and the web UI. Non-loopback
 * addresses require `allow_network_access`; see [`crate::listen::resolve`].
 */
export type ListenConfig = { listenAddress: string, allowNetworkAccess: boolean, port: number, clientHost?: string, };
/**
 * The service-hosted browser UI. It is off until the user enables it and
 * listens on loopback unless network access is explicitly allowed. Browsers
 * sign in with a generated password (`phala-ai web-ui password show`).
 */
export type WebUiConfig = { enabled: boolean, listenAddress: string, allowNetworkAccess: boolean, port: number, clientHost?: string, };
/**
 * Listener state of the service-hosted web UI. Never carries the password, its hash or session tokens.
 */
export type WebUiStatus = { enabled: boolean, listenAddress: string, allowNetworkAccess: boolean, port: number, clientHost?: string,
/**
 * Present only while the listener is bound.
 */
url?: string, error?: string, errorCode?: TextCode, };
/**
 * The settings files the backend reads. Never carries their contents.
 */
export type ConfigFiles = { configPath: string, credentialsPath: string,
/**
 * Why the current file contents are not in effect (the previous settings
 * stay in effect), with the file, line and column.
 */
error?: string,
/**
 * Unknown settings keys, which are ignored when the files are applied.
 */
warnings: Array<string>,
/**
 * Changes whenever applied settings change, including external edits.
 */
revision: number, };
export type ListenAddress = { address: string, name: string, };
export type Appearance = "system" | "light" | "dark";
export type UpdateChannel = "beta" | "stable";
export type Installation = "desktopApp" | "desktopPacman" | "desktopLinuxRepo" | "desktopAur" | "deb" | "rpm" | "pacman" | "linuxRepo" | "aur" | "installScript" | "windowsInstallScript" | "homebrew" | "npm" | "pnpm" | "bun" | "yarn" | "winget" | "portable";
export type UpdateNotice = { installation: Installation, channel: UpdateChannel, currentVersion: string,
/**
 * A newer release in the selected channel.
 */
version: string | null,
/**
 * Shell steps that install `version`, when the installation has them.
 */
commands: Array<string>,
/**
 * Whether the background service can run those steps for the web UI.
 */
canInstall: boolean, packageUrl?: string | null,
/**
 * Portable archive to extract into a fresh directory.
 */
downloadUrl: string | null, };
/**
 * Desktop notifications. The OS permission is managed by the desktop app.
 */
export type NotificationPreferences = { enabled: boolean, gateway: boolean, localApi: boolean, verification: boolean, };
export type LaunchPreferences = { openAtLogin: boolean, backgroundAtLogin: boolean, connectOnLaunch: boolean, };
/**
 * One of the [`LaunchPreferences`].
 */
export type LaunchPreference = "openAtLogin" | "backgroundAtLogin" | "connectOnLaunch";
/**
 * The system's permission to show this app's notifications.
 */
export type NotificationPermission = "granted" | "denied" | "notDetermined" | "unknown" | "unsupported";
export type NotificationPermissionStatus = { permission: NotificationPermission,
/**
 * Whether banner alerts are on, where the system reports it.
 */
alertsEnabled?: boolean, };
/**
 * The notification preferences and the system permission they need.
 */
export type NotificationConfiguration = { preferences: NotificationPreferences, permission: NotificationPermission,
/**
 * Whether banner alerts are on, where the system reports it.
 */
alertsEnabled?: boolean, };
/**
 * What a tray or menu item asks the main window to show or open.
 */
export type NavigationTarget = "overview" | "agents" | "usage" | "models" | "settings" | "profiles" | "profile-setup" | "confirm-stop-all" | "confirm-codex-service-stop";
/**
 * An action the tray or the menu bar started that failed, which the main
 * window reports.
 */
export type ActionFailure = { title: string, message: string, };
export type ProfileBackup = { version: number, profiles: Array<ProfileConfiguration>, };
export type ProfileConfiguration = { name: string, provider: ServiceProvider, remoteUrl: string, };
export type ImportResult = { imported: number, skipped: number, };
export type UsageQuery = { agent?: string, model?: string, sessionId?: string, since?: number, until?: number, cursor?: string, limit?: number,
/**
 * Only the records and the next cursor, for a page after the first: its
 * totals, series and filter choices are left empty.
 */
itemsOnly?: boolean, };
export type UsagePage = { items: Array<RequestActivity>, nextCursor: string | null, summary: UsageSummary, series: Array<UsagePoint>, modelSeries: Array<UsageModelPoint>, agents: Array<string>, models: Array<string>, };
export type UsagePoint = { day: string, requests: number, inputTokens: number, outputTokens: number, tokens: number, costUsd: number, };
export type UsageModelPoint = { day: string, model: string | null, requests: number, tokens: number, costUsd: number, };
export type AgentStatus = { id: string, name: string, configPath: string, configPathSource?: string,
/**
 * The agent's configuration folder exists; each agent creates it on
 * first run, so detection does not depend on how the CLI was installed.
 */
installed: boolean,
/**
 * The agent's configuration routes it through the Local API. A
 * connection suspended until protection resumes is recorded, not
 * connected: its own configuration is restored.
 */
connected: boolean,
/**
 * A connection record exists (whatever the config now says), including
 * a suspended one.
 */
recorded: boolean,
/**
 * The proxy would authorize this agent's token right now: recorded,
 * enabled, config readable and its routing/authentication still managed.
 */
authorized: boolean, repairAction?: AgentRepairAction, attention?: string, attentionCode?: TextCode, error?: string, errorCode?: TextCode, };
export type AgentRepairAction = "reconnect" | "disconnect";
export type AgentPreview = { agent: AgentStatus, connect: boolean, changes: Array<ConfigChange>, note: string,
/**
 * Fingerprint of the inputs the preview was computed from; `apply`
 * refuses when it no longer matches.
 */
revision: string, };
/**
 * One config field a connection changes. Sensitive fields never show their
 * values; `None` means absent.
 */
export type ConfigChange = { key: string, before: string | null, after: string | null, sensitive: boolean, };
/**
 * User choices a connection is projected with.
 */
export type ConnectOptions = {
/**
 * Optional default selected from the verified catalog. The full model
 * list is discovered natively or generated from that catalog.
 */
defaultModel?: string, };
export type AgentAccessStatus = "authorized" | "authorizationRequired" | "reauthorizationRequired";
/**
 * The desktop app's update check result for the renderer.
 */
export type UpdateInfo = { enabled: boolean, systemManaged: boolean, packageManagerChannel: boolean,
/**
 * A package page for update instructions from its owning repository.
 */
packageUrl?: string | null, currentVersion: string, channel: UpdateChannel, version: string | null,
/**
 * Steps that install `version` when a package manager or the user owns
 * the installation.
 */
upgradeCommands: Array<string>,
/**
 * Portable archive to extract into a fresh directory.
 */
downloadUrl?: string | null,
/**
 * The release page of the update the app prepared.
 */
releaseUrl?: string | null, };
/**
 * Download progress sent by the native host to the desktop UI.
 */
export type DownloadEvent = { "event": "Started", "data": { contentLength: number | null, } } | { "event": "Progress", "data": { chunkLength: number, } } | { "event": "Finished" };
/**
 * A `phala-ai cli status|install|uninstall` result; the desktop shell reads it
 * from the CLI's JSON output.
 */
export type CommandRegistration = {
/**
 * The command name to show: `phala-ai`, or `private-ai-proxy` while
 * another program has that name.
 */
command: string, executable: string, commandPath: string, installed: boolean, onPath: boolean,
/**
 * The system package owns this command and controls its removal.
 */
systemManaged: boolean, };
/**
 * The `phala-ai` command registration the renderer shows, with the error from
 * the desktop app's automatic registration attempt, if any.
 */
export type CliRegistration = { startupError?: string,
/**
 * The command name to show: `phala-ai`, or `private-ai-proxy` while
 * another program has that name.
 */
command: string, executable: string, commandPath: string, installed: boolean, onPath: boolean,
/**
 * The system package owns this command and controls its removal.
 */
systemManaged: boolean, };
export type DistributionChannel = "direct" | "macAppStore" | "web";
/**
 * What this distribution of the app may offer; the renderer hides the rest.
 */
export type DistributionCapabilities = { channel: DistributionChannel, nativeUpdates: boolean, cliRegistration: boolean, accountPortalLinks: boolean, sandboxHomeAccess: boolean, launchAtLogin: boolean, backgroundAtLogin: boolean, notifications: boolean, webUi: boolean,
/**
 * Connects coding agents to the Local API.
 */
agents: boolean,
/**
 * The Local API's port until the user chooses another.
 */
localApiPort: number, };
/**
 * `GET /api/bootstrap` on the web UI; it also tells whether this browser has
 * a session.
 */
export type WebBootstrap = { version: string, };
/**
 * A project resource Settings, the Help menu and the tray link to. The
 * renderer receives the URLs as generated constants.
 */
export type AboutLink = "documentation" | "github" | "aci";
/** The parameters each UI method takes (`ui_api::Method`). */
export type UiRequests = {
  get_state: Record<string, never>;
  start: { config: StartConfig, };
  stop: Record<string, never>;
  activate_profile: { profileId: string, };
  delete_profile: { profileId: string, };
  save_configuration: { profile: ConfidentialProfileInput, key?: string, };
  begin_account_login: { profile: ConfidentialProfileInput, };
  poll_account_login: { id: string, };
  get_account_details: { profileId: string, };
  get_account_balance: { target: AccountBalanceTarget, };
  cancel_account_login: { id: string, };
  get_client_key: Record<string, never>;
  rotate_client_key: Record<string, never>;
  save_local_api_config: { config: ListenConfig, };
  save_web_ui: { config: WebUiConfig, };
  get_web_ui_password: Record<string, never>;
  rotate_web_ui_password: Record<string, never>;
  set_web_ui_password: { password: string, };
  import_profiles: { backup: ProfileBackup, };
  export_profiles_content: Record<string, never>;
  export_diagnostics_content: Record<string, never>;
  query_usage: { query: UsageQuery, };
  get_usage_record: { recordId: string, };
  get_usage_receipt: { recordId: string, };
  list_agents: Record<string, never>;
  set_agent_connection: { agentId: string, connect: boolean, };
  agent_service_running: { agentId: string, };
  stop_agent_service: { agentId: string, };
  start_backend_service: Record<string, never>;
  save_account_login: { id: string, profile: ConfidentialProfileInput, workspaceId?: number, funding?: AccountFunding, overflowToCredits?: boolean, };
  get_organization_url: { organizationSlug: string, };
  get_top_up_url: { provider: ServiceProvider, scopeSlug?: string, };
  list_listen_addresses: Record<string, never>;
  get_agent_access: Record<string, never>;
  request_agent_access: Record<string, never>;
  get_appearance: Record<string, never>;
  set_appearance: { appearance: Appearance, };
  get_launch_preferences: Record<string, never>;
  set_launch_preference: { name: LaunchPreference, enabled: boolean, };
  get_notification_settings: Record<string, never>;
  save_notification_settings: { config: NotificationPreferences, };
  reset_settings: Record<string, never>;
  get_update_notice: Record<string, never>;
  install_update: Record<symbol, never>;
};
/** The result each UI method answers. */
export type UiResponses = {
  get_state: AppState;
  start: AppState;
  stop: AppState;
  activate_profile: AppState;
  delete_profile: AppState;
  save_configuration: AppState;
  begin_account_login: LoginPresentation;
  poll_account_login: AccountLoginDetails | null;
  get_account_details: AccountLoginDetails;
  get_account_balance: AccountBalance | null;
  cancel_account_login: void;
  get_client_key: string;
  rotate_client_key: string;
  save_local_api_config: AppState;
  save_web_ui: AppState;
  get_web_ui_password: string | null;
  rotate_web_ui_password: string;
  set_web_ui_password: AppState;
  import_profiles: ImportResult;
  export_profiles_content: string;
  export_diagnostics_content: string;
  query_usage: UsagePage;
  get_usage_record: RequestActivity;
  get_usage_receipt: string | null;
  list_agents: Array<AgentStatus>;
  set_agent_connection: AgentStatus;
  agent_service_running: boolean;
  stop_agent_service: void;
  start_backend_service: AppState;
  save_account_login: AppState;
  get_organization_url: string;
  get_top_up_url: string;
  list_listen_addresses: Array<ListenAddress>;
  get_agent_access: AgentAccessStatus;
  request_agent_access: AgentAccessStatus;
  get_appearance: Appearance;
  set_appearance: void;
  get_launch_preferences: LaunchPreferences;
  set_launch_preference: LaunchPreferences;
  get_notification_settings: NotificationConfiguration;
  save_notification_settings: void;
  reset_settings: AppState;
  get_update_notice: UpdateNotice;
  install_update: void;
};
/** A method the shared UI API accepts. */
export type UiMethod = keyof UiRequests;
export const APPEARANCE_EVENT = "pap://appearance";
export const LAUNCH_PREFERENCES_EVENT = "pap://launch-preferences";
export const SETTINGS_RESET_EVENT = "pap://settings-reset";
export const STATE_EVENT = "pap://state";
export const CLIENT_KEY_CHANGED_EVENT = "pap://client-key-changed";
export const AGENTS_CHANGED_EVENT = "pap://agents-changed";
export const NAVIGATE_EVENT = "pap://navigate";
export const ACTION_FAILURE_EVENT = "pap://action-failure";
export const CHECK_FOR_UPDATES_EVENT = "pap://check-for-updates";
/** The payload each event carries. */
export type UiEventPayloads = { "pap://appearance": Appearance, "pap://launch-preferences": LaunchPreferences, "pap://settings-reset": null, "pap://state": AppState, "pap://client-key-changed": boolean, "pap://agents-changed": null, "pap://navigate": null, "pap://action-failure": null, "pap://check-for-updates": null };
export type UiEvent = keyof UiEventPayloads;
export const ABOUT_LINKS: Record<AboutLink, string> = {"documentation":"https://github.com/Dstack-TEE/private-ai-gateway/blob/main/docs/quickstart.md","github":"https://github.com/Dstack-TEE/private-ai-gateway","aci":"https://github.com/Dstack-TEE/private-ai-gateway/blob/main/docs/attested-confidential-inference.md"};
export const AGENTS: ReadonlyArray<{ id: string, name: string, website: string }> = [{"id":"claude-code","name":"Claude Code","website":"https://code.claude.com"},{"id":"codex","name":"Codex","website":"https://developers.openai.com/codex/cli/"},{"id":"dsh","name":"DeepSeek Harness","website":"https://deepseek-harness.github.io/deepseek-harness/"},{"id":"hermes","name":"Hermes Agent","website":"https://hermes-agent.nousresearch.com"},{"id":"pi","name":"Pi","website":"https://pi.dev"},{"id":"oh-my-pi","name":"Oh My Pi","website":"https://omp.sh"},{"id":"opencode","name":"OpenCode","website":"https://opencode.ai"},{"id":"openclaw","name":"OpenClaw","website":"https://openclaw.ai"}];
export const API_KEY_PAGES: Partial<Record<ServiceProvider, string>> = {"phala":"https://cloud.phala.com/dashboard","redpill":"https://www.redpill.ai/dashboard"};
export const SERVICE_PROVIDERS: Readonly<Record<ServiceProvider, ServiceProviderInfo>> = {"phala":{"id":"phala","label":"Phala","presetUrl":"https://rapid.inference.phala.com","keyLabel":"Phala API key","accountLogin":true,"workspaces":false},"redpill":{"id":"redpill","label":"RedPill","presetUrl":"https://rapid.api.redpill.ai","keyLabel":"RedPill API key","accountLogin":true,"workspaces":true},"custom":{"id":"custom","label":"Custom","presetUrl":null,"keyLabel":"API key","accountLogin":false,"workspaces":false}};
export const DEFAULT_SERVICE_PROVIDER: ServiceProvider = "redpill";
/** The texts with a code, in English (`core/src/text.rs`). */
export const SERVICE_TEXTS = {
  "starting": "Starting…",
  "reconnecting": "Reconnecting…",
  "restartRequired": "Restart required",
  "serviceStoppedTitle": "Background service stopped",
  "localApiUnavailable": "Local API unavailable",
  "verifyingConfiguration": "Verifying configuration…",
  "verifying": "Verifying…",
  "verificationFailed": "Verification failed",
  "protectionInterrupted": "Protection interrupted",
  "notProtected": "Not protected",
  "configurationVerified": "Configuration verified",
  "apiKeyNeeded": "API key needed",
  "protected": "Protected",
  "cancelReconnection": "Cancel Reconnection",
  "cancelVerification": "Cancel Verification",
  "stopProtection": "Stop Protection",
  "startProtection": "Start Protection",
  "addProfile": "Add Profile…",
  "editProfile": "Edit Profile…",
  "startingVerifier": "Starting the verifier",
  "readingModels": "Reading the verified model list",
  "serviceStopped": "The background service stopped.",
  "serviceUnavailable": "The background service is unavailable.",
  "serviceNotRunning": "Background service is not running. Run phala-ai service start.",
  "serviceAccessDenied": "Management endpoint access denied. Use the same OS user as the background service.",
  "serviceTimedOut": "Management request timed out; its outcome may be unknown. Check state before retrying.",
  "serviceIncompatible": "Incompatible or invalid management protocol. Update the client and background service together.",
  "serviceOtherBuild": "A background service of another Phala version is running. Run phala-ai service start to replace it.",
  "serviceOtherInstallation": "The running background service belongs to another installation. Update it through its owning package manager.",
  "serviceStarting": "Background service startup or an update is already in progress.",
  "otherInstance": "Another copy of Phala is running and manages these settings. Make the change there, or close it and try again.",
  "appUpdated": "Phala was updated. Restart it to use the new version.",
  "appClosing": "The app is closing; reopen it to make changes.",
  "operationFailed": "The operation could not complete. Check the protection status and supplied configuration before retrying.",
  "busy": "Another operation is in progress. Retry after it completes.",
  "exportBusy": "Another export is in progress.",
  "sessionInterrupted": "The previous protection session was interrupted. Protection will resume after verification.",
  "networkUnavailable": "Network unavailable. Connect to a network; protection will resume automatically after verification.",
  "networkUnwatched": "Network changes could not be monitored. Reconnect protection manually after changing networks.",
  "hostUnreachable": "Cannot reach %{host}. Check the endpoint URL and your network connection.",
  "hostRefused": "%{host} refused the connection. Check the endpoint URL and port.",
  "hostTimedOut": "%{host} did not respond in time. Check the endpoint URL and your network connection.",
  "hostInsecure": "A secure connection to %{host} could not be established. Check the endpoint URL.",
  "hostNotAci": "%{host} is not a Confidential AI service: it has no attestation report. Check the endpoint URL.",
  "hostUnavailable": "%{host} is unavailable right now (HTTP %{status}). Try again later.",
  "hostStatus": "%{host} answered HTTP %{status} instead of an attestation report. Check the endpoint URL.",
  "hostResponseTooLarge": "%{host} sent an attestation or session document that is too large to verify safely.",
  "profileVerifying": "A profile is being verified; try again when it finishes.",
  "protectionStarting": "Protection is starting on %{profile}; try again when it finishes.",
  "protectionRunning": "Protection is running on %{profile}; stop it or switch profiles to restart it on another.",
  "protectionNeeded": "Start protection and wait for verification first",
  "profileToVerify": "Select or verify the Confidential AI profile before starting",
  "profileToCreate": "Create a Confidential AI profile before starting",
  "profileWithoutCredential": "Add a credential to the active Confidential AI profile",
  "profileSwitchWithoutCredential": "This profile has no credential. Add one before switching to it while protection is on.",
  "profileDeletedWhileProtected": "Stop protection before deleting a profile",
  "credentialDeletedWhileProtected": "Stop protection before deleting a profile credential",
  "apiKeyMissing": "Enter an API key",
  "apiKeyMalformed": "The API key must be a single token without spaces",
  "profileApiKeyMissing": "Enter an API key for this profile",
  "profileNameInvalid": "This profile name cannot be used. Enter a short name on one line.",
  "profileSignedOut": "This profile is signed out. Sign in again.",
  "profileGone": "This profile no longer exists. Choose another one.",
  "profileLimit": "You can keep at most %{max} profiles. Delete one that you no longer use, then try again.",
  "endpointNotHttps": "Enter an endpoint URL that starts with https://.",
  "endpointWithCredentials": "Remove the user name and password from the endpoint URL.",
  "endpointWithQuery": "Remove the “?” or “#” and everything after it from the endpoint URL.",
  "importFileInvalid": "This file cannot be imported. Choose a profile file that was exported from Phala.",
  "importFileUnreadable": "The file could not be opened. Check that you may read it, then try again.",
  "addressInUse": "Cannot listen on %{address}: %{reason}",
  "localApiBlocked": "The Local API is unavailable: %{reason}. Free the port or choose another with `phala-ai settings set local-api.port <port>`.",
  "portInUse": "Port %{port} is already in use on %{address}",
  "portPrivileged": "Port %{port} requires elevated privileges; choose another port",
  "addressNotAssigned": "Address %{address} is not assigned to this device",
  "webUiPortTaken": "Web UI port %{port} is used by the Local API; choose another port",
  "clientHostInvalid": "Enter only a host name or an IP address as the client host, without “http://” or a path.",
  "webUiPasswordMissing": "No web UI password is saved. Run `phala-ai web-ui password rotate` to create one.",
  "webUiPasswordTooLong": "This password is too long. Use at most %{max} characters.",
  "webUiSessionEnded": "This web UI session has ended. Sign in again.",
  "webUiSignInFailed": "Sign-in failed. Check the password and try again.",
  "webUiSignInThrottled": "Too many sign-in attempts. Wait a few seconds and try again.",
  "accountOrganizationRequired": "Account: Select an organization on the sign-in page and try again.",
  "accountKeysPermissionRequired": "Account: Your organization must grant key-management permission before you can sign in.",
  "accountBalanceLimited": "Account: Balance refresh is temporarily limited. Try again in a minute.",
  "accountBalanceUnavailable": "Account: Balance is temporarily unavailable. Try refreshing later.",
  "accountBalanceForbidden": "Account: Your account does not have permission to view this balance.",
  "accountConflict": "Account: Account setup conflicts with an existing account. Contact RedPill support.",
  "accountSetupUnavailable": "Account: Account setup is temporarily unavailable. Try signing in again.",
  "accountDeviceDisabled": "Account: This device key was disabled. Manage it in RedPill Keys before signing in again.",
  "accountSubscriptionKeysUnavailable": "Account: Subscription keys are currently unavailable. Choose Balance to continue.",
  "accountSubscriptionPersonalOnly": "Account: Subscriptions work only in your personal organization. Choose Balance or switch to your personal organization.",
  "accountNoSubscription": "Account: This account has no active API subscription. Choose Balance or renew your subscription.",
  "accountSubscriptionKeyLimit": "Account: This subscription has reached its key limit. Free a key slot in RedPill Keys or choose Balance.",
  "accountDeviceCredentialBroken": "Account: This device credential needs repair in RedPill Keys.",
  "accountAuthorizationInvalid": "Account: Your authorization is no longer valid. Sign in again.",
  "accountCredentialServiceUnavailable": "Account: The credential service is unavailable. Retry saving; your previous credential is unchanged.",
  "accountUnavailable": "Account: This account is unavailable. Contact your organization administrator.",
  "accountSignInUnavailable": "Account: Account sign-in is not enabled for this provider.",
  "accountDeclined": "Account: Authorization was declined.",
  "accountExpired": "Account: The sign-in expired before it finished. Sign in again.",
  "accountAnswerLost": "Account: Phala may have made a key that did not arrive. If there is a new unused key \"private-ai-proxy\" in the Phala console, delete it. Then sign in again.",
  "accountUnread": "Account: Sign-in was approved, but your account could not be read. Sign in again.",
  "accountPhalaDeclined": "Account: Phala Cloud did not approve this sign-in. Sign in again; to use a subscription, check your Private AI plan in Phala Cloud first.",
  "accountPhalaKeyRefused": "Account: Phala Cloud no longer accepts this key. Sign in again.",
  "accountPhalaNoPlan": "Account: This workspace has no active Private AI plan. Sign in again and choose Balance, or renew the plan in Phala Cloud first.",
  "accountPhalaPlanKeyLimit": "Account: This Private AI plan has reached its key limit. Delete a subscription key in Phala Cloud, then sign in again, or choose Balance.",
  "accountPhalaPlanKeysUnavailable": "Account: New subscription keys are unavailable for this Phala Cloud account. Sign in again and choose Balance, or contact Phala support.",
  "accountPhalaPlanNotOwner": "Account: Only the owner of a personal workspace can use its Private AI plan. Sign in again and choose Balance, or your own personal workspace.",
  "accountPhalaPlanUnknown": "Account: Phala Cloud could not check your Private AI plan. Sign in again in a moment.",
  "accountPhalaPlanUnpaid": "Account: The payment for this Private AI plan is not confirmed or is past due. Check the plan in Phala Cloud, then sign in again, or choose Balance.",
  "accountPhalaPrivateAiOff": "Account: Private AI is turned off for this Phala Cloud workspace. Sign in again with another workspace, or contact Phala support.",
  "accountPhalaRejected": "Account: Phala Cloud rejected the request (HTTP %{status}). Retry, or check Private AI in Phala Cloud.",
  "accountPhalaSignInLimit": "Account: This workspace has reached Phala Cloud's limit on sign-in attempts for now. Try again later.",
  "accountRejected": "Account: Service rejected the request (HTTP %{status}). Retry or contact support.",
  "accountBusy": "Account: An account operation is in progress. Finish it before signing in again.",
  "accountSignInOpen": "Account: Another sign-in is open. Finish or cancel it in the other window.",
  "accountSignInEnded": "This sign-in has ended. Sign in again.",
  "accountSignInUnfinished": "Finish signing in on the page that opened, then try again.",
  "accountServiceChanged": "The provider was changed after you signed in. Sign in again.",
  "accountWorkspaceChanged": "To change the workspace, sign in to RedPill again.",
  "accountBillingChanged": "To change the billing method, sign in to RedPill again.",
  "accountBalanceUseChanged": "To change the use of your balance, sign in to RedPill again.",
  "accountBillingMismatch": "RedPill did not use the billing method that you chose. Sign in again.",
  "accountWorkspaceMissing": "Choose a workspace, then save again.",
  "accountWithoutWorkspace": "This account has no workspace that you can use. Ask your organization’s administrator for access, then sign in again.",
  "accountTimedOut": "The provider did not answer in time. Try again.",
  "accountBillingUnknown": "Billing cannot be opened for this account yet. Refresh the account, or sign in again.",
  "accountSaveBusy": "Account: Another save is in progress. Wait for it to finish.",
  "accountSaveInterrupted": "Account: Save was interrupted. Check the saved profile before retrying.",
  "accountSaveUnknown": "Account: Save outcome is unavailable. Check the saved profile before retrying.",
  "accountDetailsUnavailable": "Account: Could not refresh account details. Try again, or sign in again.",
  "accountDeviceEnded": "Account: This device authorization is no longer active. Sign in again.",
  "accountKeyUpdateFailed": "Account: Credential update failed; retry the operation.",
  "accountKeyUpdateRefused": "Account: Credential update failed; retry or manage the key in your provider console.",
  "agentConfigUnreadable": "The agent configuration could not be read. Check its file permissions and config location, then retry.",
  "agentConfigNotSaved": "The agent settings could not be saved. Check file permissions and available disk space, then retry.",
  "agentConfigLocked": "The agent configuration transaction could not start. Check write permissions on the app data directory and retry.",
  "agentRecordUnavailable": "The agent connection record could not be read or secured. Check the app data directory permissions; do not delete the record because it contains recovery information.",
  "agentCredentialNotStored": "The agent credential could not be backed up or restored. Check that local-state.json in the app data directory is valid and writable, then retry.",
  "agentNotRestored": "Agent configuration restoration is incomplete. Stop protection, check file permissions and local-state.json in the app data directory, then retry disconnecting.",
  "agentHelperMissing": "The credential helper is missing or invalid in this installation, so agents cannot be connected",
  "agentNoModels": "This profile has no models confirmed available on the agent's API. Choose another profile and retry.",
  "agentModelIncompatible": "The selected model is unavailable on this agent's API for the current profile. Choose a supported model in the agent and retry.",
  "agentSettingsChanged": "The agent settings changed while applying this connection. Try again.",
  "agentNotReady": "The agent connection is not ready. Check protection and the selected profile, then retry.",
  "agentFailed": "The agent operation could not complete. Check the protection status and agent configuration, then retry.",
  "agentFolderMissing": "The agent's configuration folder was not found; its configuration stays restored until the agent is set up again",
  "agentRestoreIncomplete": "Configuration restoration is incomplete; retry stopping protection",
  "agentDisconnectIncomplete": "Disconnect did not complete; this agent's access is disabled until Disconnect is retried",
  "agentConnectionDisabled": "This connection is disabled; Disconnect to restore your config",
  "agentProviderSwitched": "Claude Code's provider switch changed outside the app. Access is paused. Reconnect to restore Phala routing.",
  "agentConnectionOutdated": "The configuration settings changed or this connection uses an outdated credential helper path or command. Disconnect, then Connect again to update it.",
  "agentMigrationNeeded": "Legacy Claude Code provider-switch settings require migration; reconnecting will remove them and preserve their originals.",
  "agentRoutingChanged": "The gateway endpoint or authentication settings changed outside the app. Access is paused. Reconnect this agent in the app, then restart its CLI to reload the configuration.",
  "agentAccessRevoked": "This agent's access is revoked; retry Disconnect to restore its config",
  "agentEntryUnprotected": "An OpenClaw agent entry selects another provider, so that agent is not routed through Phala. Choose a private-ai-proxy model for the entry.",
  "agentModelUnprotected": "OpenCode's selected model uses another provider, so this agent is not routed through Phala. Choose a private-ai-proxy model to use the connection.",
  "agentModelUnavailable": "`%{model}` is not available from the current profile. Choose an available model in the agent; the connection does not need to be recreated.",
  "agentConfigChanged": "Configuration changed outside the app; reconnect to apply it again",
  "agentsNotUpdated": "Agent reconciliation could not complete; stop protection and retry",
  "agentHomeNeeded": "Phala cannot use your Home folder. Allow access to it on the Agents page, then try again.",
  "updateBusy": "An update is already being installed.",
  "updateNotInstalled": "No newer version was installed. Check for updates again.",
  "updateCheckFailed": "Could not check for updates. Try again later.",
  "updateInstallationChanged": "The installation changed. Check for updates again.",
  "updateNotDownloaded": "Cannot download the update. Check your connection and retry.",
  "updateNotVerified": "The update could not be verified.",
  "updateInstallFailed": "Cannot install the verified update.",
  "fileNotSaved": "Could not save the file. Check that the folder is writable.",
  "pageNotOpened": "Cannot open the page in your browser",
  "notificationSettingsManual": "Open Notifications in your desktop environment's settings.",
  "runsInBackground": "Phala now runs in the background so protection survives restarts; turn off in Settings."
};
export const TAGLINE: string = "Private AI";
export const LOADING_STATE: AppState = {"sequence":0,"clientKeyRevision":0,"backendConnected":false,"status":"stopped","configurationVerification":false,"checks":[],"activity":[],"reconnecting":false,"verificationFailed":false,"sessionActive":false,"sessionUsage":{"requests":0,"inputTokens":0,"outputTokens":0,"cacheReadTokens":0,"cacheWriteTokens":0,"imageCount":0,"audioSeconds":0,"speechCharacters":0,"costUsd":0.0,"protected":0,"blockedLocally":0,"failedProof":0},"usageRevision":0,"config":{"remoteUrl":"https://rapid.api.redpill.ai"},"profiles":[],"activeProfileId":"","localApi":{"listenAddress":"127.0.0.1","allowNetworkAccess":false,"port":4180},"apiKeySaved":false,"webUi":{"enabled":false,"listenAddress":"127.0.0.1","allowNetworkAccess":false,"port":4182},"configFiles":{"configPath":"","credentialsPath":"","warnings":[],"revision":0},"agentsRevision":0,"protection":{"phase":"starting","title":"Starting…","titleCode":{"code":"starting"},"tone":"neutral","action":{"operation":"setUpProfile","label":"Add Profile…","labelCode":{"code":"addProfile"},"enabled":false}}};
export const UNAVAILABLE_STATE: AppState = {"sequence":0,"clientKeyRevision":0,"backendConnected":false,"status":"error","configurationVerification":false,"endpointError":"The background service stopped.","endpointErrorCode":{"code":"serviceStopped"},"checks":[],"activity":[],"reconnecting":false,"verificationFailed":false,"sessionActive":false,"sessionUsage":{"requests":0,"inputTokens":0,"outputTokens":0,"cacheReadTokens":0,"cacheWriteTokens":0,"imageCount":0,"audioSeconds":0,"speechCharacters":0,"costUsd":0.0,"protected":0,"blockedLocally":0,"failedProof":0},"usageRevision":0,"error":"The background service is unavailable.","errorCode":{"code":"serviceUnavailable"},"config":{"remoteUrl":"https://rapid.api.redpill.ai"},"profiles":[],"activeProfileId":"","localApi":{"listenAddress":"127.0.0.1","allowNetworkAccess":false,"port":4180},"apiKeySaved":false,"webUi":{"enabled":false,"listenAddress":"127.0.0.1","allowNetworkAccess":false,"port":4182},"configFiles":{"configPath":"","credentialsPath":"","warnings":[],"revision":0},"agentsRevision":0,"protection":{"phase":"localApiUnavailable","title":"Background service stopped","titleCode":{"code":"serviceStoppedTitle"},"tone":"danger","action":{"operation":"setUpProfile","label":"Add Profile…","labelCode":{"code":"addProfile"},"enabled":false}}};
export const WEB_UI_PASSWORD_MIN_LENGTH: number = 12;
export const WEB_DISTRIBUTION: DistributionCapabilities = {"channel":"web","nativeUpdates":false,"cliRegistration":false,"accountPortalLinks":true,"sandboxHomeAccess":false,"launchAtLogin":false,"backgroundAtLogin":false,"notifications":false,"webUi":true,"agents":true,"localApiPort":4180};
export const DEFAULT_LOCAL_API_CONFIG: ListenConfig = {"listenAddress":"127.0.0.1","allowNetworkAccess":false,"port":4180};
export const DEFAULT_WEB_UI_CONFIG: WebUiConfig = {"enabled":false,"listenAddress":"127.0.0.1","allowNetworkAccess":false,"port":4182};
