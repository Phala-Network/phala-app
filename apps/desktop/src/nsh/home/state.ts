// Protection in one word, for wherever only a word fits.
import { agentsView } from "../pages/agents";
import { backendUnavailable, state } from "../session";
import type { TONE_TEXT } from "../ui";
import { t, type TextKey } from "../i18n";

interface Word { text: string; tone: keyof typeof TONE_TEXT }

export function stateWord(): Word {
  const say = (key: TextKey, tone: Word["tone"]) => ({ text: t(key), tone });
  if (backendUnavailable()) return say("home.stateAttention", "warning");
  switch (state().protection.phase) {
    case "protected": return say("home.stateOn", "success");
    case "starting": case "verifying": case "verifyingConfiguration": case "reconnecting": return say("home.stateChecking", "neutral");
    case "verificationFailed": case "interrupted": case "localApiUnavailable": case "appUpdated": return say("home.stateAttention", "warning");
    default: return say("home.stateOff", "neutral");
  }
}

/** The same beside "Coding tools". An agent that needs the user counts there, too. */
export const toolsWord = (): Word => stateWord().tone === "success" && agentsView.agents().some((agent) => agent.recorded && (agent.attention || agent.error))
  ? { text: t("home.stateAttention"), tone: "warning" } : stateWord();
