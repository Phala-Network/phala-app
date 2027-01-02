import { announce, Clipboard, type ClipboardItem } from "nsh";
import { Haptics } from "nsh/mobile";
import { notify } from "../ui/Notifications";
import { toHtml } from "./formats";
import { t } from "./i18n";
import { readMarkdown } from "./markdown-document";

/** Copies a secret, by the way of the platform if there is one. Tells the user when it failed. */
export async function copySecret(text: string, copy?: (text: string) => Promise<void>): Promise<boolean> {
  if (!copy) return copyItem({ text });
  const copied = await copy(text).then(() => true, () => false);
  if (copied) announce(t("common.copied"));
  else notify(t("common.copyFailed"), "danger");
  return copied;
}

/** Tells whether it is on the clipboard, as far as the platform says, and the user when it is not. */
export async function copyItem(item: ClipboardItem): Promise<boolean> {
  const failed = await Clipboard.write(item).then((result) => result === "failed", () => true);
  if (failed) notify(t("common.copyFailed"), "danger");
  else {
    announce(t("common.copied"));
    Haptics.notification("success");
  }
  return !failed;
}

/** With its look for a program that takes it. */
export const copyDocument = (text: string) => void copyItem({ text, html: toHtml(readMarkdown(text)) });
