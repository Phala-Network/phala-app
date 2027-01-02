import { signal } from "nsh";
import { inLanguage } from "../../shared/lib/intl";
import { Button, Switch } from "../ui";
import { confirmed } from "../ui/alert";
import { notify } from "../ui/Notifications";
import { formatBytes } from "./attachments";
import { t } from "./i18n";
import { SettingRow } from "./SettingRow";
import type { ChatStore } from "./store";
import { wayBack } from "./way-back";

const timeFormat = inLanguage((language) => new Intl.DateTimeFormat(language, { dateStyle: "long", timeStyle: "short" }));

/** In the settings, where the service has computers: whether models may use it. */
export function ComputerSwitch(props: { store: ChatStore }) {
  const { store } = props;
  return (
    <SettingRow title={t("computer.allow")} description={t("computer.allowAbout")}>
      <Switch label={t("computer.allow")} checked={store.settings().computer !== false} disabled={store.settingsState() !== "ready"} onToggle={store.engine.setComputer} />
    </SettingRow>
  );
}

/** Its files, in the settings. */
export function ComputerSetting(props: { store: ChatStore; last?: boolean }) {
  const { store } = props;
  const deleting = signal(false);
  const about = () => {
    const waits = store.computerWaits();
    if (waits) return t(waits === "page" ? "computer.waitsHere" : "computer.waits");
    const stored = store.computer();
    if (!stored) return t("computer.none");
    const { files } = stored;
    return files ? t("computer.saved", { size: formatBytes(files.size), time: timeFormat().format(files.savedAt) }) : t("computer.part");
  };
  const remove = async () => {
    if (!await confirmed({ title: t("computer.deleteTitle"), description: t("computer.deleteAbout"), note: wayBack("computer"), confirm: t("common.delete"), cancel: t("common.cancel") })) return;
    deleting.set(true);
    // The service is asked, and may take a moment.
    notify(t("delete.deleting"), "neutral");
    try {
      const waits = await store.engine.removeComputer();
      if (waits) notify(t(waits === "page" ? "computer.waitsHere" : "computer.deletedLater"), "neutral");
      else notify(t("computer.deletedDone"));
    } catch {
      notify(t("computer.deleteFailed"), "danger");
    }
    deleting.set(false);
  };
  return (
    <SettingRow title={t("computer.files.title")} description={about()} last={props.last}>
      <Button variant="danger" label={t("common.delete")} accessibilityLabel={t("computer.delete")} disabled={!store.computer() || deleting()} onPress={() => void remove()} />
    </SettingRow>
  );
}
