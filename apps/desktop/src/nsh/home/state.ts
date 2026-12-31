// Protection in the words of the service, short enough for the sidebar.
import { agentsView } from "../pages/agents";
import { backendUnavailable, state } from "../session";
import type { TONE_TEXT } from "../ui";
import { serviceText, t } from "../i18n";

interface Word { text: string; tone: keyof typeof TONE_TEXT }

const attention = (): Word => ({ text: t("agents.attention"), tone: "warning" });

export function stateWord(): Word {
  const { phase, title } = state().protection;
  if (backendUnavailable() || phase === "verificationFailed" || phase === "interrupted" || phase === "localApiUnavailable" || phase === "appUpdated") return attention();
  return { text: serviceText(title), tone: phase === "protected" ? "success" : "neutral" };
}

/** The same beside "Agents". An agent that needs the user counts there, too. */
export const toolsWord = (): Word => state().protection.phase === "protected" && agentsView.agents().some((agent) => agent.recorded && (agent.attention || agent.error)) ? attention() : stateWord();
