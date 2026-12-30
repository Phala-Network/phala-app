import { Picker } from "nsh";
import type { ImageAttachment } from "./engine/types";

export const MAX_IMAGES = 4;

/** Opens the platform's picker. Images are scaled on the device before they are encrypted and sent. */
export async function pickImages(limit: number): Promise<ImageAttachment[]> {
  const picked = await Picker.pickImages({ multiple: true, limit, maxDimension: 2048, quality: 0.85 });
  return Promise.all(picked.map(async ({ file }) => ({
    id: crypto.randomUUID(),
    name: file.name,
    dataUrl: `data:${file.type};base64,${base64(new Uint8Array(await file.arrayBuffer()))}`,
  })));
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  // Spreading a whole photo would exceed the engine's argument limit.
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}
