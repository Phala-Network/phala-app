import { platform } from "nsh";
import { download } from "../download";

/**
 * Whether the file is saved or shared for certain. False when the user cancelled, and
 * where the system does not tell: in a browser, and on Android once an app was chosen.
 */
export type SaveFile = (name: string, content: string | Uint8Array<ArrayBuffer>) => boolean | Promise<boolean>;

/**
 * What to call a file whose name comes from a title. The iPhone's share sheet
 * writes the name to the system's log, so there it says nothing of the chat.
 */
export const savedName = (name: string): string =>
  platform.os === "ios" ? `Phala chat ${new Date().toISOString().slice(0, 10)}${/\.[^.]+$/.exec(name)?.[0] ?? ""}` : name;

/** What a browser does. The apps hand over their own in `ChatHost`. */
export const downloadFile: SaveFile | undefined = platform.os === "web" ? (name, content) => { download(name, content); return false; } : undefined;
