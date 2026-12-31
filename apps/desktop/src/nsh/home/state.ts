// Protection in the words of the service, for the sidebar.
import { agentsView } from "../pages/agents";
import { protectionTitle, standing } from "../pages/protection";
import { state } from "../session";
import { t } from "../i18n";

/** What the row says under its name: every state but the two that the switch shows by itself. */
export const protectionState = () => standing() === "protected" || standing() === "off" ? undefined : protectionTitle();

const agentNeedsUser = () => standing() === "protected" && agentsView.agents().some((agent) => agent.recorded && Boolean(agent.attention ?? agent.error));

/** Something has to be done on the page of Protection. An agent that needs the user counts while it is protected. */
export const needsAttention = () => standing() === "stuck" || agentNeedsUser();

export const protectionWord = () => agentNeedsUser() ? t("agents.attention") : protectionTitle();

/** The proxy was set up here, maybe before the app had Chat. */
export const usesProxy = () => state().profiles.length > 0 || agentsView.agents().some((agent) => agent.recorded);
