import { effect, lifecycle, signal, Text, untracked, View, type JSX } from "nsh";
import type { DesktopApi } from "../shared/contracts";
import { ask } from "./confirm";
import { api, backendConnected, backendUnavailable, report } from "./session";
import { Button, Muted } from "./ui";

// The move to the macOS app's new bundle identifier. Goes with ext/pap-host/src/previous.

type PreviousApp = NonNullable<DesktopApi["previousApp"]>;
const status = signal<Awaited<ReturnType<PreviousApp["status"]>> | undefined>(undefined);
let reads = 0;

/** Whether the previous copy's background service keeps this app's from starting. */
export const previousAppRunning = () => status() === "running";

async function readStatus(previous: PreviousApp) {
  const read = ++reads;
  const next = await previous.status();
  if (read === reads) status.set(next);
  return next;
}

/** Offers to replace the previous copy that a disk image install leaves. */
async function offerReplacement(previous: PreviousApp, confirm: typeof ask) {
  if (await confirm({
    title: "Replace the earlier version of Phala?",
    message: "Private AI Proxy, the earlier version, is still installed, and Phala can't run beside it. Phala will quit it, move it to the Trash and restart. Your settings are kept.",
    confirmLabel: "Move to Trash",
    cancelLabel: "Not Now",
  })) await previous.replace();
}

/** Offers the replacement again, if the previous copy is still in the way. */
export async function replaceRunning(previous: PreviousApp, confirm = ask) {
  if (await readStatus(previous) === "running") await offerReplacement(previous, confirm);
}

/**
 * Reads the status again at each report that the service is unavailable, and
 * when the user comes back: the first error stays, so stopping or removing the
 * previous copy elsewhere is not reported.
 */
export function followPreviousApp(previous: PreviousApp) {
  effect(() => {
    if (backendUnavailable() && lifecycle() === "active") untracked(() => void readStatus(previous).catch(report));
  });
}

/** Why the service is unavailable, while `previousAppRunning`. */
export function PreviousAppNotice(): JSX.Element {
  return (
    <View class="gap-0.5">
      <Text class="text-xs font-medium text-foreground">The earlier version is still installed.</Text>
      <Muted text="Private AI Proxy is using the background service, and Phala can't run beside it. Replace it to continue." />
    </View>
  );
}

/** The way out, while `previousAppRunning`. */
export function ReplacePreviousAppButton(): JSX.Element {
  const replace = () => {
    if (api.previousApp) void replaceRunning(api.previousApp).catch(report);
  };
  return <Button label="Replace Earlier Version…" onPress={replace} />;
}

/**
 * Checks for the previous copy, then, once this copy's own service answers, asks
 * about Open at Login, which macOS keeps per identifier.
 */
export function finishMoveFromPreviousApp() {
  const previous = api.previousApp;
  if (!previous) return;
  void readStatus(previous)
    .then((found) => found === "absent" ? undefined : offerReplacement(previous, ask))
    .catch(report);
  followPreviousApp(previous);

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
