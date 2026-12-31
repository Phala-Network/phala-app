// Protection in the words of the service, short enough for the sidebar.
import { agentsView } from "../pages/agents";
import { backendUnavailable, state } from "../session";
import { serviceText, t } from "../i18n";

export const NEEDS_USER = ["verificationFailed", "interrupted", "localApiUnavailable", "appUpdated"];

/** Something has to be done on the page of Protection. An agent that needs the user counts while it is protected. */
export const needsAttention = () => backendUnavailable() || NEEDS_USER.includes(state().protection.phase)
  || state().protection.phase === "protected" && agentsView.agents().some((agent) => agent.recorded && Boolean(agent.attention ?? agent.error));

export const protectionWord = () => needsAttention() ? t("agents.attention") : serviceText(state().protection.title);

/** The proxy was set up here, maybe before the app had Chat. */
export const usesProxy = () => state().profiles.length > 0 || agentsView.agents().some((agent) => agent.recorded);

export const protectedNow = () => state().protection.phase === "protected";
