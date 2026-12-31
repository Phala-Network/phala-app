// What the app beside Chat knows of protection and what can be done about it, without a look: ProtectionPage.tsx draws it.
import { activeProfile, checkSubject } from "../Overview";
import { clientKeyView } from "../client-key";
import { api, backendUnavailable, protectionPending, report, startBackend, startingBackend, state, toggleProtection } from "../session";
import { maskClientKey } from "../../shared/lib/format";
import { serviceText, t } from "../i18n";
import { NEEDS_USER } from "./state";

const phase = () => state().protection.phase;
const on = () => phase() === "protected";
export const toggle = () => void toggleProtection().catch(report);

/** Nothing is right yet: protection is refused, interrupted, or its service is away. */
export const broken = () => backendUnavailable() || NEEDS_USER.includes(phase());

/** The switch, wherever it stands. */
export const protectionSwitch = {
  checked: () => state().protection.action.operation === "stop",
  disabled: () => !state().protection.action.enabled || protectionPending(),
  busy: protectionPending,
};

/** What the state means for the agents and the Local API, which it governs alike. */
export function protectionNote(): { text: string; warning: boolean } | undefined {
  if (!state().profiles.length) return { text: t("home.offerText"), warning: false };
  if (state().protection.action.operation === "start") return { text: t("home.off"), warning: false };
  const warning = on() ? state().checks.find((check) => check.status === "pass" && check.warning)?.warning : undefined;
  if (warning) return { text: t("overview.warning", { text: warning }), warning: true };
  return on() ? { text: t("home.on"), warning: false } : undefined;
}

export const profile = () => activeProfile(state());

/** What is wrong, why, and the one way out. */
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
  const { label, enabled } = state().protection.action;
  return {
    title, act: enabled ? { label: serviceText(label), busy: protectionPending(), run: toggle } : undefined,
    text: lines(failed && t("overview.checkFailed", { check: checkSubject(failed) }), failed?.detail, phase() === "localApiUnavailable" ? error : t("home.refused")),
  };
}

/** The address and token for other apps. */
export function localApi() {
  const { key, visible, toggle } = clientKeyView();
  return {
    /** Where protection failed, requests are refused, so there is nothing to use. */
    ready: () => on() && Boolean(state().proxyUrl),
    address: () => state().proxyUrl,
    addressShown: () => state().proxyUrl?.replace("http://", ""),
    token: () => key() || undefined,
    tokenShown: () => { const known = key(); return known && !visible() ? maskClientKey(known) : known || undefined; },
    tokenVisible: visible,
    toggleToken: toggle,
  };
}
