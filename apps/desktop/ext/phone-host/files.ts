// Files between the phone apps and other apps, with the shapes the shared UI
// expects (`SaveFile` and `ChatHost.incoming` in src/nsh/chat/store.ts). The app
// needs `"share": true` in its capabilities, and the files it takes in `fileTypes`.
import { effect, lifecycle } from "nsh";
import { Application } from "nsh/desktop";
import { PhoneFiles } from "phone-host";

// Android does not say when another app has read a file, so it is deleted at the next start.
void PhoneFiles.clean().catch(() => console.warn("Files of earlier runs could not be deleted."));

export const shareFile = (name: string, content: string | Uint8Array<ArrayBuffer>): Promise<boolean> =>
  PhoneFiles.share(name, typeof content === "string" ? new TextEncoder().encode(content) : content);

/** What other apps share to this one, as text or files. NSH keeps what comes before this is called. */
export function incoming(receive: (shared: { text?: string; files: readonly File[] }) => void): () => void {
  const stopText = Application.on("openText", ({ text, subject }) => receive({ text: [subject, text].filter(Boolean).join("\n"), files: [] }));
  const stopFiles = Application.on("openFiles", async ({ paths }) => {
    const taken = await Promise.allSettled(paths.map(async (path) => new File([new Uint8Array(await PhoneFiles.take(path))], path.split("/").at(-1)!)));
    const files = taken.flatMap((file) => file.status === "fulfilled" ? file.value : []);
    if (files.length < paths.length) console.warn("A shared file could not be read.");
    receive({ files });
  });
  let stopped = false;
  // The user comes to the app after the iPhone's share extension.
  effect(() => {
    if (lifecycle() === "active") void sealed(receive, () => stopped).catch(() => console.warn("Shared items could not be read."));
  });
  return () => { stopped = true; stopText(); stopFiles(); };
}

/** Gives what the share extension sealed for the app. It stays there while the app is locked. */
async function sealed(receive: Parameters<typeof incoming>[0], stopped: () => boolean): Promise<void> {
  // The app locks in the same moment as it becomes active.
  await Promise.resolve();
  const texts: string[] = [], files: File[] = [];
  while (!stopped()) {
    const item = await PhoneFiles.nextShared();
    if (!item) break;
    const content = new Uint8Array(item.content);
    if (item.name) files.push(new File([content], item.name));
    else texts.push(new TextDecoder().decode(content));
  }
  if (texts.length || files.length) receive({ text: texts.join("\n"), files });
}
