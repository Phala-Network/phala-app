import { effect, Text, untracked } from "nsh";
import { ActionMenu, Icon, icons } from "../ui";
import { notify } from "../ui/Notifications";
import { t } from "./i18n";
import type { ChatStore } from "./store";

const MODES = ["auto", "manual"] as const;

/** In the line under the message box of a chat with a folder: whether the user is asked before each new file, and each change and plan of moves where there are any. */
export function FolderMode(props: { store: ChatStore; class: string; onDone: () => void }) {
  const { store } = props;
  const writer = () => store.foldersOn().length ? store.folderWriter() : undefined;
  const mode = () => writer()?.mode(store.selected().id);
  // A chat begins with what was chosen last.
  effect(() => {
    const now = writer(), { id } = store.selected();
    if (now && !now.mode(id)) untracked(() => void now.setMode(id).catch(() => {}));
  });
  const title = () => t(store.folderMoves() ? "move.mode" : store.folderEdits() ? "edit.mode" : "create.mode");
  const about = () => t(store.folderMoves() ? "move.autoAbout" : store.folderEdits() ? "edit.autoAbout" : "create.autoAbout");
  const choose = (next: (typeof MODES)[number]) => void writer()?.setMode(store.selected().id, next).then(props.onDone, () => notify(t("create.modeFailed"), "danger"));
  return (
    <If when={mode()}>
      {(now) => (
        <ActionMenu offset={6} class={`${props.class} shrink-0 aria-expanded:bg-foreground/8`} label={`${title()}: ${t(`create.${now()}`)}. ${about()}`}
          sections={[{ title: title(), detail: about(), actions: MODES.map((each) => ({ label: t(`create.${each}`), checked: now() === each, onSelect: () => choose(each) })) }]}>
          <Text class="text-xs text-foreground">{t(`create.${now()}`)}</Text>
          <Icon source={icons.chevronDown} size={12} muted />
        </ActionMenu>
      )}
    </If>
  );
}
