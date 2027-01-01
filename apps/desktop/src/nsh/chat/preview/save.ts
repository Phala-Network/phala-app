// Every button that saves a file of a chat does it here.
import { notify } from "../../ui/Notifications";
import { t } from "../i18n";
import { type SaveFile, savedName } from "../save-file";
import { endingOf, type FileItem } from "./file";
import { hasScripts } from "./find";

/** Saves a file as it is, and says what to know of it. Tells whether it could. */
export async function saveItem({ name, load }: Pick<FileItem, "name" | "load">, saveFile: SaveFile): Promise<boolean> {
  try {
    const content = new Uint8Array(await load());
    await saveFile(savedName(name), content);
    if (["html", "htm", "xhtml", "svg"].includes(endingOf(name)) && hasScripts(new TextDecoder().decode(content))) notify(t("preview.savedScripts"), "neutral");
    return true;
  } catch {
    notify(t("computer.saveFailed"), "danger");
    return false;
  }
}
