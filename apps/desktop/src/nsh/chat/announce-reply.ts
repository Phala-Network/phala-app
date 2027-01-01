import { announce, effect } from "nsh";
import type { Message } from "./engine/types";
import { t } from "./i18n";
import { cutShort, endedBy, shownProof } from "./reply-end";

/** Says when a reply starts, how it ends and when it lacks a proof, which is silent for who does not see it, and none of its words. */
export function announceReply(chat: () => string, last: () => Message | undefined, temporary = () => false) {
  let before: { chat: string; reply?: string; streaming: boolean; lack?: string } = { chat: "", streaming: false };
  effect(() => {
    const message = last();
    const reply = message?.role === "assistant" ? message : undefined;
    const proof = reply && shownProof(reply)?.state;
    const now = {
      chat: chat(), reply: reply?.id, streaming: reply?.status === "streaming",
      lack: proof && proof !== "verified" && proof !== "verifying" ? t(`lock.${proof}`) : undefined,
    };
    if (now.chat === before.chat) {
      if (now.streaming && !before.streaming) announce(t("announce.writing"));
      else if (reply && now.reply === before.reply) {
        // The box of an error is an alert, which says itself.
        const ended = before.streaming && !now.streaming && reply.status !== "error";
        const said = [ended && (cutShort(reply, temporary()) ?? endedBy(reply) ?? t("announce.done")), now.lack !== before.lack && now.lack].filter(Boolean);
        if (said.length) announce(said.join(" "));
      }
    }
    before = now;
  });
}
