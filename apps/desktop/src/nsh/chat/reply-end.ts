// How a reply ended, in the words under it and for a screen reader.
import { proofOf } from "./engine/reply";
import type { AssistantMessage, Verification } from "./engine/types";
import { t } from "./i18n";

/** Why the reply ends early, when it can go on from there. */
export const cutShort = (message: AssistantMessage, temporary: boolean): string | undefined => message.truncated ? t("message.truncated")
  : message.status === "interrupted" ? t(temporary ? "message.temporaryLost" : "message.interrupted")
  : undefined;

/** Who ended the reply, when that was not the model. */
export const endedBy = (message: AssistantMessage): string | undefined => message.finishReason === "content_filter" ? t("message.filtered")
  : message.status === "stopped" ? t("message.stopped")
  : undefined;

/** What the check has found. While the reply is written there is only a failure to tell, of the part it goes on from. */
export function shownProof(message: AssistantMessage): Verification | undefined {
  const found = proofOf(message);
  return message.status === "streaming" && found?.state !== "failed" ? undefined : found;
}
