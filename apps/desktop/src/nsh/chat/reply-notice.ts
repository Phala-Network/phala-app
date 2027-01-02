// Tells who asked that a reply is ready while they look at something else. It never says what about: others may see the screen.
import { batch, cleanup, computed, effect, lifecycle, type NotificationPermission, Notifications, signal, untracked } from "nsh";
import { isMobileApp } from "../ui";
import { deviceChoice } from "../device-choice";
import { t } from "./i18n";
import type { ChatStore } from "./store";

const PREFIX = "reply:";

export const replyNotices = deviceChoice("chat.replyNotices", ["off", "on"]);
const permission = signal<NotificationPermission>("unavailable");
/** Whether the system has said so. */
const known = signal(false);
/** Undefined where there are none. A phone stops the app soon after it leaves the screen, so there only the service could tell. */
export const noticePermission = () => isMobileApp || permission() === "unavailable" ? undefined : permission();
export const noticesOn = () => replyNotices.value() === "on" && noticePermission() === "granted";
/** Undefined until it is known what the system allows. */
export const noticesWanted = () => known() ? noticesOn() : undefined;

/** Call it when the user presses something: browsers let nothing else ask. */
export async function setReplyNotices(on: boolean) {
  if (on) permission.set(await Notifications.requestPermission());
  replyNotices.set(on && permission() === "granted" ? "on" : "off");
}

export function noticeReply(chat: string, whole: boolean) {
  if (lifecycle() === "active" || !noticesOn()) return;
  void Notifications.show({ id: PREFIX + chat, title: t(whole ? "notice.ready" : "notice.ended") }).catch(() => {});
}

/** Follows the permission and what the user presses, while the page that calls this is there. `show` brings it to the front. */
export function followNotices(store: ChatStore, show: () => void) {
  if (isMobileApp) return;
  effect(() => {
    // The user may have been in the system's settings.
    if (lifecycle() === "active") void Notifications.permission().then((now) => batch(() => { permission.set(now); known.set(true); }), () => {});
  });
  // The chat itself changes with every piece of a reply.
  const chosen = computed(() => store.selected().id);
  effect(() => {
    if (lifecycle() === "active") void Notifications.close(PREFIX + chosen()).catch(() => {});
  });
  /** The steps that wait for the user's word, each told of once. */
  const told = new Set<string>();
  effect(() => {
    for (const { chat, step } of store.folderWriter()?.questions() ?? []) {
      if (told.has(step)) continue;
      told.add(step);
      if (untracked(() => lifecycle() === "active" || !noticesOn())) continue;
      void Notifications.show({ id: PREFIX + chat, title: t("notice.asks") }).catch(() => {});
    }
  });
  const pressed = signal<string | undefined>(undefined);
  cleanup(Notifications.on("press", ({ id }) => { if (id.startsWith(PREFIX)) pressed.set(id.slice(PREFIX.length)); }));
  // A press may have started the app.
  effect(() => {
    const chat = pressed();
    if (!chat || store.history().state !== "ready") return;
    pressed.set(undefined);
    store.engine.select(chat);
    show();
  });
}
