import { effect, signal, untracked } from "nsh";
import type { DesktopApi } from "../shared/contracts";
import { ask } from "./confirm";
import { api, backendConnected, report } from "./session";

// The move to the macOS app's new bundle identifier. Goes with ext/pap-host/src/previous.

type PreviousApp = NonNullable<DesktopApi["previousApp"]>;
const status = signal<Awaited<ReturnType<PreviousApp["status"]>> | undefined>(undefined);

/** Whether the previous copy's background service keeps this app's from starting. */
export const previousAppRunning = () => status() === "running";

/** Offers to replace the previous copy that a disk image install leaves. */
export async function offerReplacement(previous = api.previousApp, confirm = ask) {
  if (await confirm({
    title: "Replace the earlier version of Phala?",
    message: "Private AI Proxy, the earlier version, is still installed, and Phala can't run beside it. Phala will quit it, move it to the Trash and restart. Your settings are kept.",
    confirmLabel: "Move to Trash",
    cancelLabel: "Not Now",
  })) await previous?.replace();
}

export async function checkPreviousApp(previous: PreviousApp, confirm = ask) {
  status.set(await previous.status());
  if (status() !== "absent") await offerReplacement(previous, confirm);
}

/**
 * Checks for the previous copy, then, once this copy's own service answers, asks
 * about Open at Login, which macOS keeps per identifier.
 */
export function finishMoveFromPreviousApp() {
  const previous = api.previousApp;
  if (!previous) return;
  void checkPreviousApp(previous).catch(report);

  let asked = false;
  effect(() => {
    if (asked || status() !== "absent" || !backendConnected()) return;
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
