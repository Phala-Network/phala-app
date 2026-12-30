import { effect, signal, untracked } from "nsh";
import { ask } from "./confirm";
import { api, backendConnected, report } from "./session";

/**
 * Finishes the move to the macOS app's new bundle identifier: offers to remove
 * the previous copy a disk image install leaves, then, once this copy's own
 * service answers, asks about Open at Login, which macOS keeps per identifier.
 * Goes with ext/pap-host/src/previous.
 */
export function finishMoveFromPreviousApp() {
  const previous = api.previousApp;
  if (!previous) return;
  const alone = signal(false);
  void (async () => {
    if (!await previous.exists()) {
      alone.set(true);
    } else if (await ask({
      title: "Replace the earlier version of Phala?",
      message: "Private AI Proxy, the earlier version, is still installed, and Phala can't run beside it. Phala will quit it, move it to the Trash and restart. Your settings are kept.",
      confirmLabel: "Move to Trash",
      cancelLabel: "Not Now",
    })) {
      await previous.replace();
    }
  })().catch(report);

  let asked = false;
  effect(() => {
    if (asked || !alone() || !backendConnected()) return;
    asked = true;
    untracked(() => void (async () => {
      if (await previous.takeLoginQuestion() && await ask({
        title: "Open Phala at login?",
        message: "To macOS this version is a new app, so Open at Login is off. Turn it on if you used it before.",
        confirmLabel: "Open at Login",
        cancelLabel: "Not Now",
      })) await api.setLaunchPreference("openAtLogin", true);
    })().catch(report));
  });
}
