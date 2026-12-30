// Export on the phone apps, with the shape the shared UI expects (`SaveFile` in
// src/nsh/chat/save-file.ts). The app needs `"share": true` in its capabilities.
import { PhoneFiles } from "phone-host";

// Android does not say when another app has read a file, so it is deleted at the next start.
void PhoneFiles.clean().catch(() => console.warn("Earlier exports could not be deleted."));

export const shareFile = (name: string, content: string): Promise<void> => PhoneFiles.share(name, content);
