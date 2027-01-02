// Asks who holds the phone before it shows the chats again.
import { effect, lifecycle, signal, Text, untracked, View, type JSX } from "nsh";
import { Button, Icon, icons } from "../ui";
import { notify } from "../ui/Notifications";
import { t } from "./i18n";
import { lockAfter } from "./preferences";

/** The phone's own check of who holds it. */
export interface PhoneUser {
  /** Whether the phone has a passcode, a face or a fingerprint to ask for. */
  available: () => Promise<boolean>;
  /** Asks for it. False when the user gives up. */
  unlock: (reason: string) => Promise<boolean>;
  /** Keeps the app's content out of the app switcher, or no longer. */
  cover: (on: boolean) => Promise<void>;
}

/** Locked from the start, and again when the app was `away` for the time that the user chose. */
export function createLock(user: PhoneUser, away: () => boolean, now: () => number = Date.now) {
  const locked = signal(lockAfter.value() !== "off");
  const asking = signal(false);
  /** The phone asks by itself once for each time the app locks. */
  let ask = locked();
  let left: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const lock = () => {
    locked.set(true);
    ask = true;
  };

  const unlock = async () => {
    if (asking()) return;
    asking.set(true);
    try {
      // Who removed the phone's passcode knew it, and there is nothing left to ask for.
      if (!await user.available()) lockAfter.set("off");
      else if (!await user.unlock(t("lock.reason"))) return;
      locked.set(false);
    } finally {
      asking.set(false);
    }
  };

  effect(() => {
    const gone = away();
    untracked(() => {
      const after = lockAfter.value();
      if (gone) {
        if (after === "off" || locked()) return;
        left ??= now();
        // Some phones let it run on while it is away.
        timer ??= setTimeout(lock, Number(after) * 60_000);
        return;
      }
      clearTimeout(timer);
      timer = undefined;
      const time = left === undefined ? 0 : now() - left;
      // A clock that was set back does not keep the app open.
      if (left !== undefined && after !== "off" && (time < 0 || time >= Number(after) * 60_000)) lock();
      left = undefined;
      if (ask) {
        ask = false;
        void unlock();
      }
    });
  });
  effect(() => {
    user.cover(lockAfter.value() !== "off").catch(() => console.warn("The app switcher could not be covered."));
  });
  return { locked, asking, unlock };
}

/** Shows nothing of `children` while the app is locked, and reads nothing for them. */
export function AppLock(props: { user: PhoneUser; children: () => JSX.Element }) {
  const lock = createLock(props.user, () => lifecycle() === "background");
  return (
    <If when={lock.locked()} else={props.children()}>
      <View class="flex-1 items-center justify-center gap-6 bg-background px-4">
        <View class="size-12 items-center justify-center rounded-full bg-muted"><Icon source={icons.lock} size={24} /></View>
        <Text role="header" class="text-center text-2xl font-medium tracking-[-0.018em] text-foreground">{t("lock.locked")}</Text>
        <View class="w-full max-w-sm"><Button wide size="md" variant="primary" label={t("lock.unlock")} disabled={lock.asking()} onPress={() => void lock.unlock()} /></View>
      </View>
    </If>
  );
}

/** Turning the lock on takes what will open it. */
export async function setLock(user: PhoneUser, after: string) {
  if (lockAfter.value() === "off") {
    if (!await user.available()) return notify(t("lock.none"), "passing");
    if (!await user.unlock(t("lock.reason"))) return;
  }
  lockAfter.set(after);
}
