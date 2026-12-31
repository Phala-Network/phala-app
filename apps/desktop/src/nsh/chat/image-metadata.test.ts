import { expect, test } from "nsh/test";
import { readSource } from "./attachments";
import type { ImagePart } from "./engine/types";
import { canShow, MAX_MEGAPIXELS, sidesOf, withoutMetadata } from "./image-metadata";
import { toBase64 } from "./service/bytes";

/** Pictures of 8 × 4 pixels made with ImageMagick. */
const JPEG = "/9j/4AAQSkZJRgABAQAAAAAAAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAAEAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAXEAEAAwAAAAAAAAAAAAAAAAAAAxRS/8QAFQEBAQAAAAAAAAAAAAAAAAAABAb/xAAbEQABBAMAAAAAAAAAAAAAAAABAAMUkQRSU//aAAwDAQACEQMRAD8Aibk2gFhEx+YoJMp/c2V//9k=";
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAEAQMAAACJA+yzAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGUExURf8AAP///0EdNBEAAAABYktHRAH/Ai3eAAAAB3RJTUUH6gweCy0rjv4TpwAAAAtJREFUCNdjYIAAAAAIAAEvIN0xAAAAAElFTkSuQmCC";
const GIF = "R0lGODlhCAAEAPAAAP8AAAAAACH5BAAAAAAAIf8LSW1hZ2VNYWdpY2sOZ2FtbWE9MC40NTQ1NDUALAAAAAAIAAQAAAIFhI+piwUAOw==";
const WEBP = "UklGRmAAAABXRUJQVlA4WAoAAAAQAAAABwAAAwAAQUxQSAoAAAABB1DAiAhERP8DVlA4IDAAAADQAQCdASoIAAQAAgA0JaACdLoB+AADsAD+8MQL/yC5YXXI1/8gP+QH/ID/+PIAAAA=";

const picture = (base64: string) => Uint8Array.from(atob(base64), (letter) => letter.charCodeAt(0));
const latin = (text: string) => Uint8Array.from(text, (letter) => letter.charCodeAt(0));
const textOf = (bytes: Uint8Array) => String.fromCharCode(...bytes);
const join = (...parts: readonly Uint8Array[]) => Uint8Array.from(parts.flatMap((part) => [...part]));
const number = (value: number, bytes: number, little = false) => {
  const digits = Array.from({ length: bytes }, (_, index) => value >>> 8 * (bytes - 1 - index) & 255);
  return Uint8Array.from(little ? digits.reverse() : digits);
};

/** What a phone writes: little-endian, the camera's name, turned by 90°, and 37° 46' 30" N. */
const TIFF = (() => {
  const entry = (tag: number, type: number, count: number, value: number) => join(number(tag, 2, true), number(type, 2, true), number(count, 4, true), number(value, 4, true));
  return join(
    latin("II*\0"), number(8, 4, true),
    number(3, 2, true), entry(0x010f, 2, 12, 80), entry(0x0112, 3, 1, 6), entry(0x8825, 4, 1, 50), number(0, 4, true),
    number(2, 2, true), entry(1, 2, 2, 0x4e), entry(2, 5, 3, 92), number(0, 4, true),
    latin("PhoneCamera\0"), ...[37, 1, 46, 1, 30, 1].map((value) => number(value, 4, true)),
  );
})();
const LATITUDE = textOf(join(...[37, 1, 46, 1].map((value) => number(value, 4, true))));

const segment = (marker: number, data: Uint8Array) => join(Uint8Array.of(0xff, marker), number(data.length + 2, 2), data);
const pngChunk = (name: string, data: Uint8Array) => join(number(data.length, 4), latin(name), data, number(0, 4));
const webpChunk = (name: string, data: Uint8Array) => join(latin(name), number(data.length, 4, true), data, new Uint8Array(data.length & 1));
const inserted = (bytes: Uint8Array, at: number, ...parts: readonly Uint8Array[]) => join(bytes.subarray(0, at), ...parts, bytes.subarray(at));

const photos = {
  "image/jpeg": join(
    inserted(picture(JPEG), 20, segment(0xe1, join(latin("Exif\0\0"), TIFF)), segment(0xe1, latin("http://ns.adobe.com/xap/1.0/\0<x>PhoneCamera</x>")),
      segment(0xe2, latin("ICC_PROFILE\0colours")), segment(0xe2, latin("MPF\0PhoneCamera")), segment(0xfe, latin("PhoneCamera"))),
    // The film of a live photo.
    latin("ftypmp42 PhoneCamera"),
  ),
  "image/png": join(inserted(picture(PNG), 33, pngChunk("eXIf", TIFF), pngChunk("tEXt", latin("Comment\0PhoneCamera")), pngChunk("iCCP", latin("colours"))), latin("PhoneCamera")),
  "image/webp": (() => {
    const bytes = join(picture(WEBP), webpChunk("ICCP", latin("colours")), webpChunk("EXIF", TIFF), webpChunk("XMP ", latin("<x>PhoneCamera</x>")));
    bytes[20]! |= 0x20 | 0x08 | 0x04;
    bytes.set(number(bytes.length - 8, 4, true), 4);
    return bytes;
  })(),
  "image/gif": inserted(picture(GIF), 19, join(Uint8Array.of(0x21, 0xfe, 11), latin("PhoneCamera\0"))),
};

/** The Exif that is left: turned by 90°, and nothing else. */
const TURNED = textOf(join(latin("MM\0*"), number(8, 4), number(1, 2), number(0x0112, 2), number(3, 2), number(1, 4), number(6, 2)));

test("a photo leaves the device without place, camera, comments and hidden copies", async () => {
  for (const [type, bytes] of Object.entries(photos)) {
    expect(textOf(bytes)).toContain("PhoneCamera");
    if (type !== "image/gif") expect(textOf(bytes)).toContain(LATITUDE);
    // The wrong name: what counts is what the file is.
    const attached = await readSource({ name: "photo.jpg", type: "", size: bytes.length, read: async () => bytes }, { room: 0, signal: new AbortController().signal });
    if (typeof attached === "string" || attached.type !== "image") throw new Error(`${type}: ${JSON.stringify(attached)}`);
    expect(attached.dataUrl.startsWith(`data:${type};base64,`)).toBe(true);
    const sent = textOf(picture(attached.dataUrl.split(",")[1]!));
    for (const secret of ["PhoneCamera", LATITUDE]) expect(sent.includes(secret)).toBe(false);
    if (type === "image/gif") continue;
    expect(sent).toContain(TURNED);
    expect(sent).toContain("colours");
  }
});

test("the picture itself is not touched", () => {
  const jpeg = withoutMetadata(photos["image/jpeg"])!.bytes;
  // From the first table to the end.
  const from = textOf(picture(JPEG)).indexOf("\xff\xdb");
  expect(textOf(jpeg).endsWith(textOf(picture(JPEG).subarray(from)))).toBe(true);
  const stripped = withoutMetadata(photos["image/webp"])!.bytes;
  expect(textOf(stripped)).toContain(textOf(picture(WEBP).subarray(30)));
  expect(new DataView(stripped.buffer).getUint32(4, true)).toBe(stripped.length - 8);
  // The new block has the checksum that zlib gives.
  expect(textOf(withoutMetadata(photos["image/png"])!.bytes)).toContain(`${TURNED}\0\0\0\0\0\0\xd6\x67\x4b\x69`);
});

test("an altered file is read or refused, and does not hang", () => {
  for (const [type, original] of Object.entries(photos)) {
    const end = type === "image/webp" ? original.length - 60 : 120;
    for (let at = 2; at < end; at += 1) {
      const bytes = original.slice();
      bytes[at] = 0xff;
      let result: ReturnType<typeof withoutMetadata>;
      try {
        result = withoutMetadata(bytes);
      } catch {
        continue;
      }
      expect(result === undefined || result.bytes.length <= bytes.length).toBe(true);
    }
  }
});

test("a HEIC photo is refused, with the way out", async () => {
  const bytes = join(number(24, 4), latin("ftypheic"), new Uint8Array(12));
  const read = (name: string) => readSource({ name, type: "", size: bytes.length, read: async () => bytes }, { room: 100_000, signal: new AbortController().signal });
  expect(await read("IMG_1.HEIC")).toBe("IMG_1.HEIC is a HEIC photo, which cannot be sent. Save it as JPEG, then add it again.");
  expect(await read("IMG_1.jpg")).toBe("IMG_1.jpg is a HEIC photo, which cannot be sent. Save it as JPEG, then add it again.");
});

test("a picture is made smaller only when it is too large, and not at all when it is far too large", async () => {
  const sides: number[] = [];
  const add = (bytes: Uint8Array, size = bytes.length) => readSource({ name: "a.png", type: "", size, read: async () => bytes }, {
    room: 0, signal: new AbortController().signal, shrinkPicture: async (_, side) => { sides.push(side); return photos["image/png"]; },
  });
  /** The same picture, which says that it is of this size. */
  const says = (width: number, height: number) => {
    const bytes = photos["image/png"].slice();
    bytes.set(join(number(width, 4), number(height, 4)), 16);
    return bytes;
  };
  for (const bytes of Object.values(photos)) expect(sidesOf(withoutMetadata(bytes)!)).toEqual([8, 4]);
  for (const bytes of [...Object.values(photos), says(2048, 2048)]) expect(await add(bytes)).toMatchObject({ type: "image" });
  expect(sides).toEqual([]);
  expect(await add(says(20, 2049))).toMatchObject({ dataUrl: (await add(photos["image/png"]) as ImagePart).dataUrl });
  expect(sides).toEqual([2048]);
  expect(await add(says(60_000, 60_000))).toMatch(/^a\.png is larger than \d+ megapixels\.$/);
  // One that came another way is measured before it is shown, by what its first bytes say.
  const url = (bytes: Uint8Array) => `data:image/png;base64,${toBase64(bytes)}`;
  const late = inserted(photos["image/jpeg"], 2, ...Array.from({ length: 13 }, () => segment(0xe1, new Uint8Array(65_000))));
  for (const bytes of [...Object.values(photos), late]) expect(canShow(url(bytes))).toBe(true);
  for (const bytes of [says(60_000, 60_000), says(60_000, 0), photos["image/png"].subarray(0, 20), latin("<svg/>")]) expect(canShow(url(bytes))).toBe(false);
  // The same JPEG, which says that it is of this size, progressive or not, and samples its two last colours like this.
  const jpeg = (progressive: boolean, side: number, sampling: number) => {
    const bytes = photos["image/jpeg"].slice();
    const at = bytes.findIndex((byte, index) => byte === 0xff && bytes[index + 1] === 0xc0);
    bytes[at + 1] = progressive ? 0xc2 : 0xc0;
    bytes.set(join(number(side, 2), number(side, 2)), at + 5);
    bytes[at + 11] = sampling;
    return bytes;
  };
  // Of the pixels an ordinary one may have, a progressive one may have half when its colours are halved both ways, else a third.
  const most = Math.sqrt(MAX_MEGAPIXELS * 1e6);
  for (const [progressive, part, sampling] of [[false, 1, 0x22], [true, 2, 0x22], [true, 3, 0x11]] as const) {
    const side = Math.sqrt(1 / part) * most;
    expect(canShow(url(jpeg(progressive, Math.floor(side), sampling)))).toBe(true);
    expect(canShow(url(jpeg(progressive, Math.ceil(side) + 1, sampling)))).toBe(false);
  }
  expect(await add(jpeg(true, Math.floor(most), 0x22))).toBe("a.png is too large to open on this device.");
  expect(await add(says(60_000, 0))).toBe("a.png could not be read.");
  expect(await add(photos["image/png"], 51 * 1024 * 1024)).toBe("a.png is larger than 50 MB.");
  expect(sides).toEqual([2048]);
});
