import { platform } from "nsh";
import { pickSavePath } from "nsh/desktop";
import { writeFile } from "fs/promises";

/** Saves text where the user chooses: a download in a browser, the system's dialog on a desktop. */
export async function saveFile(name: string, content: string, type: string): Promise<void> {
  if (platform.os === "web") {
    const url = URL.createObjectURL(new Blob([content], { type }));
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    document.body.append(link);
    link.click();
    link.remove();
    // The browser reads it after the click returns.
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
    return;
  }
  const path = await pickSavePath({ fileName: name });
  if (path) await writeFile(path, content);
}
