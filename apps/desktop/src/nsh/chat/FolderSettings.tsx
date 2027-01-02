import { View } from "nsh";
import { Button, icons, Muted, Section } from "../ui";
import { notify } from "../ui/Notifications";
import { createRows } from "../ui/rows";
import { t } from "./i18n";
import { startFoldersOver } from "./FolderPlace";
import { SettingRow } from "./SettingRow";
import type { ChatStore } from "./store";

/** In the settings of an app that can use folders: those the user allowed. */
export function FolderSetting(props: { store: ChatStore }) {
  const folders = () => props.store.folders;
  const trusted = () => folders()?.trusted() ?? [];
  const blocked = () => folders()?.blocked();
  const rows = createRows(() => trusted().map(({ id }) => id));
  const remove = async (id: string, name: string) => {
    rows.hold(id);
    try {
      await folders()!.forget(id);
      notify(t("folder.removed", { name }));
    } catch {
      notify(t("folder.removeFailed"), "danger");
    }
  };
  return (
    <If when={folders() && (props.store.features().folder || trusted().length || blocked())}>
      <Section title={t("folder.trusted")}>
        <View class="flex-row flex-wrap items-center gap-2 py-2">
          <View class="min-w-0 flex-1 basis-48"><Muted text={t(blocked() ? `folder.${blocked()!}` : trusted().length ? props.store.folderEdits() ? "folder.trustedAboutEdit" : props.store.folderWriter() ? "folder.trustedAboutWrite" : "folder.trustedAbout" : "folder.noneTrusted")} /></View>
          <If when={blocked() === "lostKey"}><Button label={t("folder.startOver")} icon={icons.trash} onPress={() => void startFoldersOver(props.store)} /></If>
        </View>
        <Each of={blocked() ? [] : trusted()} key={({ id }) => id}>
          {(folder, index) => (
            <SettingRow title={folder().name} description={folder().available ? folder().path : `${folder().path} · ${t("folder.gone")}`} last={index() === trusted().length - 1}>
              <Button ref={rows.ref(() => folder().id)} variant="danger" label={t("folder.remove")} accessibilityLabel={t("folder.removeNamed", { name: folder().name })} onPress={() => void remove(folder().id, folder().name)} />
            </SettingRow>
          )}
        </Each>
      </Section>
    </If>
  );
}
