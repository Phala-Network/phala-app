// What the home knows of the proxy and what can be done about it, without a look: Cards.tsx draws it.
import { signal, Storage } from "nsh";
import { accountBalance, activeProfile, balanceProfile, checkSubject } from "../Overview";
import { clientKeyView } from "../client-key";
import { resetsOn } from "../pages/account-balance";
import { agentsView, setConnection } from "../pages/agents";
import { formatMoney } from "../pages/format";
import { api, backendUnavailable, protectionPending, report, startBackend, startingBackend, state, toggleProtection } from "../session";
import { maskClientKey } from "../../shared/lib/format";
import type { AgentStatus, ConfidentialProfile } from "../../shared/contracts";
import { countText, serviceText, t } from "../i18n";

const TOOLS = 3;
const NOT_NOW = "home.offer";

const phase = () => state().protection.phase;
const on = () => phase() === "protected";
export const toggle = () => void toggleProtection().catch(report);

/** Nothing is right yet: protection is refused, interrupted, or its service is away. */
const broken = () => backendUnavailable() || ["verificationFailed", "interrupted", "localApiUnavailable", "appUpdated"].includes(phase());
const usesTools = () => agentsView.agents().some((agent) => agent.recorded || agent.id in agentsView.pending());

/**
 * What the home is about for this user:
 * - `loading`: the first answers of the service are not in, so nothing can take its place for good.
 * - `new`: the proxy was never set up. `idle`: it has an account, and no tool yet.
 * - `trouble`: something needs the user first. `ready`: all else.
 */
export function situation(): "loading" | "new" | "idle" | "trouble" | "ready" {
  if (broken()) return "trouble";
  if (phase() === "starting" || agentsView.detecting()) return "loading";
  if (!state().profiles.length) return "new";
  const toolsKnown = agentsView.access() === "authorized" && !agentsView.problem();
  return toolsKnown && !usesTools() && state().protection.action.operation === "start" ? "idle" : "ready";
}

/** The switch, wherever it stands. */
export const protectionSwitch = {
  checked: () => state().protection.action.operation === "stop",
  disabled: () => !state().protection.action.enabled || protectionPending(),
  busy: protectionPending,
};

/** What the state means for the agents and the Local API, which it governs alike. */
export function protectionNote(): { text: string; warning: boolean } | undefined {
  if (state().protection.action.operation === "start") return { text: t("home.off"), warning: false };
  const warning = on() ? state().checks.find((check) => check.status === "pass" && check.warning)?.warning : undefined;
  if (warning) return { text: t("overview.warning", { text: warning }), warning: true };
  return on() ? { text: t("home.on"), warning: false } : undefined;
}

export const profile = () => activeProfile(state());

/** What is wrong, why, and the one way out. Without `act` that is the switch. */
export function trouble(): { title: string; text: string; act?: { label: string; busy: boolean; run: () => void } } {
  const lines = (...parts: (string | false | undefined)[]) => parts.filter(Boolean).join("\n");
  const relaunch = api.relaunch;
  if (state().appOutdated) {
    return {
      title: t("overview.updated"), text: t("overview.updatedText"),
      act: relaunch && { label: t("overview.restartApp"), busy: false, run: () => void relaunch().catch(report) },
    };
  }
  const title = serviceText(state().protection.title);
  const error = serviceText(state().error ?? "");
  if (backendUnavailable()) {
    return {
      title, text: lines(error && t("overview.details", { text: error }), t("overview.serviceStopped")),
      act: { label: t(startingBackend() ? "overview.starting" : "overview.startService"), busy: startingBackend(), run: () => void startBackend() },
    };
  }
  const failed = phase() === "verificationFailed" ? state().checks.find((check) => check.status === "fail") : undefined;
  return { title, text: lines(failed && t("overview.checkFailed", { check: checkSubject(failed) }), failed?.detail, phase() === "localApiUnavailable" ? error : t("home.refused")) };
}

export const isChosen = (agent: AgentStatus) => agentsView.pending()[agent.id] ?? agent.recorded;
export const connect = (agent: AgentStatus, connected: boolean) => { if (!agentsView.locked()) void setConnection(agent, connected); };
const installed = () => agentsView.agents().filter((agent) => agent.installed);

/** The agents in use, and one to add. Their page has them all. */
export const tools = {
  fact() {
    const count = installed().filter(isChosen).length;
    // While protection is off they are on their own accounts.
    return count ? t(on() ? "agents.connectedCount" : "home.inactive", { count }) : t("agents.notConnected");
  },
  next: () => installed().find((agent) => !isChosen(agent) && !agent.error),
  shown: () => installed().filter(isChosen).slice(0, tools.next() ? TOOLS - 1 : TOOLS),
  /** Why there is nothing to show. */
  empty: () => installed().some((agent) => isChosen(agent) || !agent.error) ? undefined : t(agentsView.problem() ? "overview.agentsUnavailable" : "agents.none"),
};

/** The address and token for other apps. */
export function localApi() {
  const client = clientKeyView();
  const token = () => client.key() || undefined;
  return {
    fact: () => t(on() && state().proxyUrl ? "overview.available" : "common.unavailable"),
    address: () => state().proxyUrl,
    addressShown: () => state().proxyUrl?.replace("http://", ""),
    token,
    tokenShown: () => { const key = token(); return key && !client.visible() ? maskClientKey(key) : key; },
    tokenVisible: client.visible,
    toggleToken: client.toggle,
  };
}

export interface UsageFacts {
  fact: string;
  /** What belongs to the fact, such as the plan and when it is full again. */
  note?: string;
  session: string;
  /** Where to add money, if money is what pays. */
  billing?: () => void;
}

function sessionFacts(): { requests: number; cost: string } | undefined {
  if (!on() && !state().sessionActive && !state().reconnecting) return undefined;
  const { requests, costUsd } = state().sessionUsage;
  return { requests, cost: formatMoney(costUsd) };
}

/** This session in one line, for the menu of the account. */
export function sessionLine(): string | undefined {
  const session = sessionFacts();
  return session && countText("home.session", session.requests, { cost: session.cost });
}

/** For a profile that says nothing of what is left: what this session used. */
export function sessionUsage(): UsageFacts {
  const session = sessionFacts();
  return session ? { fact: countText("home.requests", session.requests), session: t("home.sessionCost", { cost: session.cost }) } : { fact: "—", session: t("overview.noRequests") };
}

/** The profile that can say what is left, if there is one. */
export const paying = balanceProfile;

/** What `paid` has left, then this session. "Paid by", the approved ways to pay, belongs here too. */
export function paidUsage(paid: () => ConfidentialProfile): () => UsageFacts {
  // An account says what it has at any time, a key only while it is in use.
  const { balance, billing } = accountBalance(paid, () => paid().auth.kind === "oauth" || on());
  const left = (): Pick<UsageFacts, "fact" | "note" | "billing"> | undefined => {
    const value = balance();
    if (!value) return undefined;
    const { auth } = paid();
    // The same choice as on Overview: a plan where it pays, else the money.
    if (!value.subscriptionInactive && value.balanceUsd !== null && !(auth.kind === "oauth" && auth.funding === "subscription")) {
      const granted = Number(value.grantedUsd ?? 0);
      return { fact: formatMoney(Number(value.balanceUsd)), note: granted > 0 ? t("overview.promo", { amount: formatMoney(granted) }) : t("home.balance"), billing: billing() };
    }
    if (value.subscriptionInactive) return { fact: t("balance.inactive"), note: value.planName ?? undefined };
    if (value.usedPercent !== null) return { fact: t("home.left", { percent: Math.max(0, 100 - value.usedPercent) }), note: [value.planName, resetsOn(value)].filter(Boolean).join(" · ") };
    return value.planName ? { fact: value.planName } : undefined;
  };
  return () => {
    const known = left();
    const session = sessionFacts();
    return known ? { ...known, session: session ? countText("home.session", session.requests, { cost: session.cost }) : t("overview.noRequests") } : sessionUsage();
  };
}

/** The first step for who has no tool in the proxy: an account for the tools, then a tool. */
export const offer = {
  title() {
    const agents = installed().slice(0, 2).map(({ name }) => name).join(t("home.and"));
    return agents ? t("home.offerFound", { agents }) : t("home.offer");
  },
  /** The tool to connect, once there is an account. */
  tool: () => state().profiles.length ? installed()[0] : undefined,
  needsAccount: () => !state().profiles.length,
};

/** Whether the user put the offer away. Undefined until that is known. */
export function offerDismissal() {
  const dismissed = signal<boolean | undefined>(undefined);
  void Storage.getItem(NOT_NOW).then((value) => dismissed.set(value !== null), () => dismissed.set(false));
  return { dismissed: () => dismissed(), dismiss: () => { dismissed.set(true); void Storage.setItem(NOT_NOW, "1").catch(() => {}); } };
}
