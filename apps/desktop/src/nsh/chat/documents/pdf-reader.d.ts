// `ext/pdf-reader`, which only the phone app links: NSH writes the types of the modules in `nsh.json` alone.
declare module "pdf-reader" {
  export const PdfReader: { read(file: Uint8Array, room: number): Promise<string>; shrink(file: Uint8Array, side: number): Promise<Uint8Array> };
}
