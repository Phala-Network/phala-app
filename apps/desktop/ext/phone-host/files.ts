// Files between the phone apps and other apps, with the shapes the shared UI
// expects (`SaveFile` and `ChatHost.incoming` in src/nsh/chat/store.ts). The app
// needs `"share": true` in its capabilities, and the files it takes in `fileTypes`.
import { Application } from "nsh/desktop";
import { PhoneFiles } from "phone-host";

// Android does not say when another app has read a file, so it is deleted at the next start.
void PhoneFiles.clean().catch(() => console.warn("Files of earlier runs could not be deleted."));

export const shareFile = (name: string, content: string): Promise<void> => PhoneFiles.share(name, content);

/** What other apps share to this one, as text or files. NSH keeps what comes before this is called. */
export function incoming(receive: (shared: { text?: string; files: readonly File[] }) => void): () => void {
  const stopText = Application.on("openText", ({ text, subject }) => receive({ text: [subject, text].filter(Boolean).join("\n"), files: [] }));
  const stopFiles = Application.on("openFiles", async ({ paths }) => {
    const taken = await Promise.allSettled(paths.map(async (path) => new File([new Uint8Array(await PhoneFiles.take(path))], path.split("/").at(-1)!)));
    const files = taken.flatMap((file) => file.status === "fulfilled" ? file.value : []);
    if (files.length < paths.length) console.warn("A shared file could not be read.");
    receive({ files });
  });
  return () => { stopText(); stopFiles(); };
}
