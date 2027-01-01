const TYPES: Record<string, string> = { json: "application/json", md: "text/markdown", csv: "text/csv", txt: "text/plain" };

/** Hands a file to the user of a browser. */
export function download(name: string, content: string | Uint8Array<ArrayBuffer>): void {
  const url = URL.createObjectURL(new Blob([content], { type: TYPES[name.slice(name.lastIndexOf(".") + 1)] }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  // The browser reads it after the click returns.
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
