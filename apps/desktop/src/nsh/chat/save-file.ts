import { platform } from "nsh";

export type SaveFile = (name: string, content: string) => void | Promise<void>;

const TYPES: Record<string, string> = { json: "application/json", md: "text/markdown", csv: "text/csv", txt: "text/plain" };

/** A download in a browser. NSH has no way to hand a file to the user on a phone yet. */
export const downloadFile: SaveFile | undefined = platform.os !== "web" ? undefined : (name, content) => {
  const url = URL.createObjectURL(new Blob([content], { type: TYPES[name.slice(name.lastIndexOf(".") + 1)] }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  // The browser reads it after the click returns.
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
};
