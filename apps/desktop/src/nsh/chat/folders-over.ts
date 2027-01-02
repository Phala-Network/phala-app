import { notify } from "../ui/Notifications";
import { t } from "./i18n";
import type { ChatStore } from "./store";

/** Forgets the permissions whose key is gone, so that folders can be added again. */
export const startFoldersOver = (store: ChatStore) => store.folders!.startOver().catch(() => notify(t("folder.startOverFailed"), "danger"));
