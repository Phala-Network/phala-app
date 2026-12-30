import { announce, effect } from "nsh";
import type { Message } from "./engine/types";
import { t } from "./i18n";

/** Says when a reply starts and ends, which is silent for who does not see it, and none of its words. */
export function announceReply(chat: () => string, last: () => Message | undefined) {
  let before = { id: "", streaming: false };
  effect(() => {
    const message = last();
    const status = message?.role === "assistant" ? message.status : undefined;
    const now = { id: chat(), streaming: status === "streaming" };
    if (now.id === before.id && now.streaming !== before.streaming) {
      announce(t(now.streaming ? "announce.writing" : status === "done" ? "announce.done" : status === "stopped" ? "message.stopped" : "announce.ended"));
    }
    before = now;
  });
}
