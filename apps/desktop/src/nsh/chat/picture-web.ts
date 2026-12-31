// Pictures in a browser, which decodes them in a process of its own.
import type { ShrinkPicture } from "./attachments";

const QUALITY = 0.85;

/** What is transparent stays so, as a PNG. Of an animation the first picture is left. */
export const shrinkPicture: ShrinkPicture = async (file, side) => {
  const picture = await createImageBitmap(new Blob([file as Uint8Array<ArrayBuffer>]), { imageOrientation: "from-image" });
  const canvas = document.createElement("canvas");
  const scale = Math.min(1, side / Math.max(picture.width, picture.height));
  canvas.width = Math.max(1, Math.round(picture.width * scale));
  canvas.height = Math.max(1, Math.round(picture.height * scale));
  const context = canvas.getContext("2d")!;
  context.imageSmoothingQuality = "high";
  context.drawImage(picture, 0, 0, canvas.width, canvas.height);
  picture.close();
  const png = file[0] === 0x89 || isClear(context.getImageData(0, 0, canvas.width, canvas.height).data);
  const small = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, png ? "image/png" : "image/jpeg", QUALITY));
  if (!small) throw new Error("The picture could not be written.");
  return new Uint8Array(await small.arrayBuffer());
};

function isClear(pixels: Uint8ClampedArray): boolean {
  for (let at = 3; at < pixels.length; at += 4) if (pixels[at]! < 255) return true;
  return false;
}
