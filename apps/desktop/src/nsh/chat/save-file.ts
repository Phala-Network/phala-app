import { platform } from "nsh";
import { download } from "../download";

export type SaveFile = (name: string, content: string) => void | Promise<void>;

/** What a browser does. The apps hand over their own in `ChatHost`. */
export const downloadFile: SaveFile | undefined = platform.os === "web" ? download : undefined;
