// The file of an export: the zip as ChatGPT and Claude send it, the
// `conversations.json` in it, or what "Export all chats" saved. It is read on this device, and its chats alone.
import { DocumentError } from "./documents/document";
import { openZip } from "./documents/zip";
import { type ImportedChats, type ImportOptions, readExport } from "./engine/import";
import { offered } from "./engine/trial";
import { MANIFEST, type OldChats, type OldOptions, PackageError, readOldPackage } from "./engine/import-redpill";

/** The text of all chats, unpacked. */
const MAX_TEXT = 512 * 1024 * 1024;

type ImportTrouble = "tooLarge" | "unknown";

/** Newer exports of ChatGPT come in several numbered files. */
const CHATS = /(^|\/)conversations(-\d+)?\.json$/i;

export async function readExportFile(file: Uint8Array, options: ImportOptions): Promise<ImportedChats | ImportTrouble> {
  let whole: ImportedChats | undefined;
  try {
    for await (const content of contents(file)) {
      const part = readExport(JSON.parse(new TextDecoder().decode(content)), options);
      if (!part) return "unknown";
      whole = whole ? {
        ...part, chats: whole.chats.concat(part.chats), files: whole.files + part.files,
        documents: whole.documents + part.documents, unreadable: whole.unreadable + part.unreadable,
      } : part;
    }
  } catch (error) {
    return error instanceof DocumentError && error.trouble === "unpacked" ? "tooLarge" : "unknown";
  }
  return whole ?? "unknown";
}

/** The same for the package of the old RedPill Chat. Nothing when the file is none or that is switched off, `newer` for one of a later form. A damaged manifest rejects the file. Individual bad entries are reported separately. */
export async function readOldChats(file: Uint8Array, options: OldOptions): Promise<OldChats | "newer" | "damaged" | "tooLarge" | undefined> {
  if (!offered.oldChats || file[0] !== 0x50 || file[1] !== 0x4b) return undefined;
  const zip = (() => { try { return openZip(file, options.budget ?? MAX_TEXT); } catch { return undefined; } })();
  if (!zip?.names.includes(MANIFEST)) return undefined;
  try {
    return await readOldPackage(zip, options);
  } catch (error) {
    if (error instanceof PackageError) return error.trouble;
    throw error;
  }
}

async function* contents(file: Uint8Array): AsyncGenerator<Uint8Array> {
  if (file[0] !== 0x50 || file[1] !== 0x4b) return yield file;
  const zip = openZip(file, MAX_TEXT);
  const names = zip.names.filter((name) => CHATS.test(name)).sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  for (const name of names) yield (await zip.read(name))!;
}
