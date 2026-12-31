import { platform } from "nsh";
import { download } from "../download";

export type SaveFile = (name: string, content: string) => void | Promise<void>;

/**
 * What to call a file whose name comes from a title. The iPhone's share sheet
 * writes the name to the system's log, so there it says nothing of the chat.
 */
export const savedName = (name: string): string =>
  platform.os === "ios" ? `Phala chat ${new Date().toISOString().slice(0, 10)}${name.slice(name.lastIndexOf("."))}` : name;

/** What a browser does. The apps hand over their own in `ChatHost`. */
export const downloadFile: SaveFile | undefined = platform.os === "web" ? download : undefined;
