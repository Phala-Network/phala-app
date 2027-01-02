import { platform, View } from "nsh";
import { Button, icons, Muted, Section } from "../ui";
import { notify } from "../ui/Notifications";
import { createRows } from "../ui/rows";
import { sentences, t } from "./i18n";
import { startFoldersOver } from "./FolderPlace";
import { FormerRows } from "./package/folder-edit-ui";
import { SettingRow } from "./SettingRow";
import type { ChatStore } from "./store";

/** In the settings of an app that can use folders: those the user allowed. */
export function FolderSetting(props: { store: ChatStore }) {
  const folders = () => props.store.folders;
  const trusted = () => folders()?.trusted() ?? [];
  const blocked = () => folders()?.blocked();
  /** Texts from before changes that could not be verified: of one folder, or of those not trusted any more. */
  const former = (id?: string) => (props.store.rewind?.backups() ?? []).filter(({ grant }) => id ? grant === id : !trusted().some((folder) => folder.id === grant));
  const edits = () => props.store.folderEdits();
  const about = () => {
    const why = blocked();
    if (why) return sentences(t(`folder.${why}`), why === "lostKey" && props.store.rewind && t("edit.copiesLost"));
    if (!trusted().length) return t("folder.noneTrusted");
    // Windows keeps other apps out meanwhile.
    // Each was allowed for something of its own, which stands at it.
    if (props.store.folderMoves()) return sentences(t("folder.trustedAboutMove"), t("move.copies"), platform.os !== "windows" && t("edit.sameMoment"), t("move.close"), t("move.emptyFolder"));
    return edits() ? sentences(t("folder.trustedAboutEdit"), t("edit.copies"), platform.os !== "windows" && t("edit.sameMoment")) : t(props.store.folderWriter() ? "folder.trustedAboutWrite" : "folder.trustedAbout");
  };
  const isLast = (index: number) => index === trusted().length - 1 && !former().length;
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
    <If when={folders() && (props.store.features().folder || trusted().length || blocked() || props.store.rewind?.backups().length)}>
      <Section title={t("folder.trusted")}>
        <View class="flex-row flex-wrap items-center gap-2 py-2">
          <View class="min-w-0 flex-1 basis-48"><Muted text={about()} /></View>
          <If when={blocked() === "lostKey"}><Button label={t("folder.startOver")} icon={icons.trash} onPress={() => void startFoldersOver(props.store)} /></If>
        </View>
        <Each of={blocked() ? [] : trusted()} key={({ id }) => id}>
          {(folder, index) => (
            <>
              <SettingRow title={folder().name} description={[folder().path, !folder().available && t("folder.gone"), folders()?.writing && t(`edit.scope.${folder().scope}`)].filter(Boolean).join(" · ")} last={isLast(index()) && !former(folder().id).length}>
                <Button ref={rows.ref(() => folder().id)} variant="danger" label={t("folder.remove")} accessibilityLabel={t("folder.removeNamed", { name: folder().name })} onPress={() => void remove(folder().id, folder().name)} />
              </SettingRow>
              <FormerRows store={props.store} of={former(folder().id)} last={isLast(index())} />
            </>
          )}
        </Each>
        <FormerRows store={props.store} of={former()} strays last />
      </Section>
    </If>
  );
}
