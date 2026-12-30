import { announce, Clipboard, type ClipboardItem } from "nsh";
import { notify } from "../ui/Notifications";
import { t } from "./i18n";

/** Tells whether it is on the clipboard, as far as the platform says, and the user when it is not. */
export async function copyItem(item: ClipboardItem): Promise<boolean> {
  const failed = await Clipboard.write(item).then((result) => result === "failed", () => true);
  if (failed) notify(t("common.copyFailed"), "danger");
  else announce(t("common.copied"));
  return !failed;
}
