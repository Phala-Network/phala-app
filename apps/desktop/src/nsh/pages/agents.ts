// The workspace and tray share a live list. Only Enable requests access to Home.
import { cleanup, computed, effect, signal, untracked } from "nsh";
import { agentIntegrationsLocked, completeAgentStatuses, readAgentIntegrations, supportedAgentStatuses } from "../../shared/lib/agent-integrations";
import type { AgentAccessStatus, AgentStatus } from "../../shared/contracts";
import { ask } from "../confirm";
import { api, backendUnavailable, capabilities, notify, report, resettingSettings, state } from "../session";
import { t } from "../i18n";

/** The agent whose background service keeps the settings it started with. */
const SERVICE_AGENT = "codex";

const agents = signal<AgentStatus[]>(supportedAgentStatuses());
const access = signal<AgentAccessStatus | undefined>(undefined);
const loaded = signal(false);
const failures = signal(0);
const authorizing = signal(false);
/** Connection changes under way, by agent: what each asks for. */
const pending = signal<Record<string, boolean>>({});
let generation = 0;
/** Changes when the shared list is cleared, so a change finishing afterwards writes nothing. */
let epoch = 0;

/** Discard the workspace’s agent state on sign-out. */
function reset(): void {
  generation++;
  epoch++;
  agents.set(supportedAgentStatuses());
  access.set(undefined);
  loaded.set(false);
  failures.set(0);
  authorizing.set(false);
  pending.set({});
}

const requiresAuthorization = () => capabilities.sandboxHomeAccess;

async function read(enable = false): Promise<void> {
  const run = ++generation;
  try {
    const result = await readAgentIntegrations(api, requiresAuthorization(), enable);
    if (run !== generation) return;
    access.set(result.accessStatus);
    agents.set(completeAgentStatuses(result.agents));
    failures.set(0);
  } catch (error) {
    if (run !== generation) return;
    failures.update((count) => count + 1);
    if (enable) report(error);
  } finally {
    if (run === generation) loaded.set(true);
  }
}

/** Own detection, pending changes and retry timers for the whole signed-in workspace. */
export function followAgents(): void {
  cleanup(reset);
  const revision = computed(() => {
    const current = state();
    if (current.backendConnected === false) return undefined;
    return JSON.stringify([current.backendInstance, current.agentsRevision, current.catalog?.revision, current.protection.phase === "protected"]);
  });
  effect(() => {
    if (revision() !== undefined) untracked(() => void read());
  });
  effect(() => {
    const attempts = failures();
    if (!attempts || revision() === undefined) return;
    const delay = Math.min(1000 * 2 ** (attempts - 1), 30_000);
    const timer = setTimeout(() => void read(), delay);
    return () => clearTimeout(timer);
  });
  cleanup(api.onAgentsChange(() => void read()));
}

export const agentsView = {
  agents: () => agents(),
  access: () => (requiresAuthorization() ? access() : "authorized") as AgentAccessStatus | undefined,
  authorizing: () => authorizing(),
  pending: () => pending(),
  changing: () => Object.keys(pending()).length > 0,
  /** Why the agents can't be listed yet: access is being checked, required or granted. */
  detectionLabel: (): string | undefined => {
    const status = agentsView.access();
    return status === "authorized" ? undefined : authorizing() ? t("agents.waiting") : status ? t("agents.required") : t("agents.checking");
  },
  /** No detection result has arrived yet, and none has failed. */
  detecting: () => !loaded() && !agentsView.problem(),
  problem: () => failures() > 0 || backendUnavailable(),
  locked: () => resettingSettings() || agentIntegrationsLocked(agentsView.access(), authorizing()) || state().backendConnected === false,
};

/** The only action that requests Home access. */
export async function requestAccess(): Promise<void> {
  if (!requiresAuthorization() || authorizing()) return;
  const started = epoch;
  authorizing.set(true);
  try {
    await read(true);
  } finally {
    if (started === epoch) authorizing.set(false);
  }
}

/** Connects or disconnects one agent with the backend's own preview; one change per agent at a time. */
export async function setConnection(agent: AgentStatus, connect: boolean, focusWindow?: () => void): Promise<void> {
  if (agentsView.locked() || agent.id in pending()) return;
  pending.update((current) => ({ ...current, [agent.id]: connect }));
  const started = epoch;
  try {
    const status = await api.setAgentConnection(agent.id, connect);
    if (started !== epoch) return;
    agents.update((list) => list.map((entry) => entry.id === status.id ? status : entry));
    notify(t(connect ? "agents.connectedNow" : "agents.disconnectedNow", { agent: agent.name }));
    if (agent.id !== SERVICE_AGENT || !await api.agentServiceRunning(agent.id).catch(() => false) || started !== epoch) return;
    focusWindow?.();
    const confirmed = await ask({
      title: t("agents.codexTitle"),
      message: t("agents.codexText"),
      cancelLabel: t("agents.later"),
      confirmLabel: t("agents.codexStop"),
      destructive: true,
    });
    if (!confirmed || started !== epoch) return;
    await api.stopAgentService(agent.id);
    if (started === epoch) notify(t("agents.codexStopped"));
  } catch (error) {
    if (started !== epoch) return;
    focusWindow?.();
    report(error);
  } finally {
    // After a reset the list is someone else's: leave it as it is.
    if (started === epoch) {
      pending.update((current) => {
        const next = { ...current };
        delete next[agent.id];
        return next;
      });
      void read();
    }
  }
}

export async function openWebsite(agent: AgentStatus): Promise<void> {
  try {
    await api.openAgentWebsite(agent.id);
  } catch (error) {
    report(error);
  }
}

/** A saved agent keeps pointing at the Local API, which refuses it until protection is verified. */
export const working = (agent: AgentStatus) => agent.connected && state().protection.phase === "protected";

/** The state a row shows, from the change under way to the agent's own. */
export function presence(agent: AgentStatus, detectionLabel: string | undefined): { label: string; tone: "success" | "warning" | "danger" | "neutral" } {
  const change = pending()[agent.id];
  if (detectionLabel) return { label: detectionLabel, tone: "neutral" };
  if (change !== undefined) return { label: change ? t("agents.connecting") : t("agents.disconnecting"), tone: "neutral" };
  if (!agent.installed) return { label: t("agents.missing"), tone: "neutral" };
  if (agent.attention) return { label: t("agents.attention"), tone: "warning" };
  if (agent.error) return { label: t("agents.error"), tone: "danger" };
  if (working(agent)) return { label: t("agents.connected"), tone: "success" };
  // Saved, and waiting until protection resumes.
  if (agent.recorded) return { label: t("agents.inactive"), tone: "neutral" };
  return { label: t("agents.notConnected"), tone: "neutral" };
}
