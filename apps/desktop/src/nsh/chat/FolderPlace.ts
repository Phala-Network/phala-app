// Folders as a place where the open chat works: what the menu under the message box offers of them, and what is said when they cannot be used. Only in apps that can use folders.
import { type Action, type ActionSection, icons } from "../ui";
import { choose } from "../ui/alert";
import { notify } from "../ui/Notifications";
import type { Reason } from "./Composer";
import type { Chosen } from "./engine/folder-read";
import { sentences, t } from "./i18n";
import type { Asks, ChatStore } from "./store";

/** Why none can be chosen now. */
const BARS = { noKeyStore: "folder.noKeyStore", lostKey: "folder.lostKey", unavailable: "folder.unavailable", temporary: "place.temporary", otherModel: "place.otherModel", research: "place.research" } as const;

/** Forgets the permissions whose key is gone, so that folders can be added again. */
export const startFoldersOver = (store: ChatStore) => store.folders!.startOver().catch(() => notify(t("folder.startOverFailed"), "danger"));

/** Takes folders off the next message of the open chat. */
async function takeOff(store: ChatStore, ids: readonly string[]) {
  const chat = store.selected().id;
  if (store.unsent.chooseFolders(store.unsent.folders(chat).filter((id) => !ids.includes(id)), chat)) return;
  for (const id of ids) await store.folders!.remove(chat, id);
}

/** What a folder is allowed for: also what it stays allowed for, whatever the service offers later. */
const NOTICE = { read: "folder.notice", create: "folder.noticeWrite", change: "folder.noticeEdit" } as const;
const allow = async ({ name, path, scope }: Chosen) => await choose({
  title: t("folder.allowTitle", { name }), description: path, note: t(NOTICE[scope]), answers: [{ id: "allow", label: t("folder.allow") }], cancel: t("common.cancel"),
}) === "allow";

async function add(store: ChatStore, id: string) {
  const chat = store.selected().id;
  if (!store.unsent.chooseFolders([...store.unsent.folders(chat), id], chat)) await store.folders!.add(chat, id);
}

/** The system's picker adds to a chat. For one not begun the draft keeps it instead, as that chat ends when it is left. */
async function pick(store: ChatStore) {
  const chat = store.selected().id;
  await store.folders!.choose(chat, allow);
  const picked = store.folders!.selected(chat).map(({ id }) => id);
  if (!picked.length || !store.unsent.chooseFolders([...new Set([...store.unsent.folders(chat), ...picked])], chat)) return;
  for (const id of picked) await store.folders!.remove(chat, id);
}

/** Nothing where the service offers none and none is chosen. */
export function folderPlaces(store: ChatStore, asks: () => Asks, onDone: () => void) {
  const on = store.foldersOn;
  const folders = store.folders;
  if (!folders || (!store.features().folder && !on().length)) return undefined;
  const use = () => store.folderUse(asks());
  const bar = () => { const is = use(); return is in BARS ? t(BARS[is as keyof typeof BARS]) : undefined; };
  const isFull = () => folders.full(store.unsent.folders());
  const fail = () => notify(t("folder.addFailed"), "danger");
  return {
    use, bar,
    /** Several can be on at once. */
    known: (): Action[] => folders.trusted().map(({ id, name, path, available }, _, all) => {
      const isOn = on().some((folder) => folder.id === id);
      return {
        // Two of one name are told apart by where they are.
        label: all.filter((other) => other.name === name).length > 1 ? path : name,
        value: available ? undefined : t("folder.gone"), icon: icons.folder, checked: isOn, several: true,
        // One that is on can always be taken off.
        disabled: !isOn && (!available || Boolean(bar()) || isFull()),
        onSelect: () => void (isOn ? takeOff(store, [id]) : add(store, id)).then(onDone, fail),
      };
    }),
    more: (): ActionSection => ({
      ...folders.blocked() && { title: t("folder.trusted"), detail: bar() },
      actions: [folders.blocked() === "lostKey"
        ? { label: t("folder.startOver"), icon: icons.trash, onSelect: () => void startFoldersOver(store).then(onDone) }
        : { label: t("folder.add"), icon: icons.folderPlus, disabled: Boolean(bar()) || isFull(), onSelect: () => void pick(store).then(onDone, fail) }],
    }),
    clear: () => takeOff(store, store.unsent.folders()),
  };
}

/** Why the next message of the open chat cannot have its folders, and the way on. */
export function folderReason(store: ChatStore, chooseModel: () => void): Reason | undefined {
  const warning = { tone: "warning", icon: icons.triangleAlert } as const;
  const blocked = store.foldersBlocked();
  if (blocked) return { ...warning, text: sentences(t(`folder.${blocked}`), blocked === "lostKey" && store.folderEdits() && t("edit.copiesLost")), ...blocked === "lostKey" && { retry: t("folder.startOver"), act: () => void startFoldersOver(store) } };
  const again = store.readFolders();
  if (again) return { ...warning, text: t("folder.unread"), retry: t("common.tryAgain"), act: again };
  const ids = store.unsent.folders();
  if (!ids.length) return undefined;
  const use = store.folderUse(store.asks());
  const off = (those: readonly string[]) => ({ retry: t("folder.takeOff"), act: () => void takeOff(store, those).catch(() => {}) });
  if (use === "otherModel") return { ...warning, text: t("folder.otherModel"), retry: t("composer.chooseModel"), act: chooseModel };
  if (use === "research" || use === "unavailable") return { ...warning, text: t(use === "research" ? "folder.research" : "folder.unavailableAbout"), ...off(ids) };
  const gone = store.foldersOn().find(({ available }) => !available);
  return gone && { ...warning, text: t("folder.goneAbout", { name: gone.name }), ...off([gone.id]) };
}
