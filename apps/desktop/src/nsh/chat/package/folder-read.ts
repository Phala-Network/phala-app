// Replaced in the staged desktop copy only for packages with folder access.
import type * as Feature from "./with-folder-read";
export const folderEngine: typeof Feature.folderEngine | undefined = undefined;
export const folderChoice: typeof Feature.folderChoice | undefined = undefined;
export const nativeFolders: typeof Feature.nativeFolders = () => undefined;
export const folderTransport: typeof Feature.folderTransport = () => undefined;
