// No editor or drafts to send. Still account for local edits made by an earlier build.
import { signal } from "nsh";
import { documentBackup, sessionIn } from "../engine/document-backup";
import { SESSION } from "../engine/drafts";

export const DocumentsSheet: typeof import("../DocumentsSheet").DocumentsSheet = () => null;
export const DocumentEditor: typeof import("../preview/DocumentEditor").DocumentEditor = () => null;
export const saveActions: typeof import("../DocumentsSheet").saveActions = () => [];
export const documentTitle: typeof import("../beside").documentTitle = () => "";

const nothing = () => undefined;
export const createBeside: typeof import("../beside").createBeside = ({ service, storage, device }) => {
  const drafts = () => Promise.race([
    device.then(async (own) => (await own?.heads() ?? []).filter(({ chat }) => chat.startsWith(SESSION))).catch(() => undefined),
    new Promise<undefined>((resolve) => setTimeout(resolve, 2000)),
  ]);
  return {
    service, able: () => false, shown: nothing, behind: signal(false), entries: () => [],
    close: nothing, refresh: async () => {}, hasRoom: () => false, begin: nothing, open: nothing,
    target: nothing, sentFiles: new WeakMap(),
    writing: { service, letters: () => 0, source: nothing, pen: nothing, show: nothing },
    forget: nothing, taken: signal({}), discard: async () => false, unsafe: () => false,
    file: nothing, takeOff: nothing, sent: nothing,
    waits: async () => (await drafts())?.length !== 0,
    async withDocuments(chats) {
      const left = await drafts();
      const mine = left?.flatMap((record) => sessionIn(record) ?? []) ?? [];
      return documentBackup(storage, chats, mine, mine.length !== left?.length);
    },
  };
};
export const documentDraft: typeof import("../beside").documentDraft = () => ({
  along: () => undefined, documentFits: () => false, hold: nothing,
  withDocument: (_chat, _file, send) => send(),
});
