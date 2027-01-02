import { utf8 } from "../service/bytes";

/** A file name that reads as it is, also for a file that was stored without one: marks that turn the direction of text can make `fdp.exe` look like `exe.pdf`. */
export const cleanName = (name = ""): string => name.replace(/[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069/\\]/gu, "_").trim().replace(/^\.+$/, "") || "file";

/** Names of 255 bytes at most, each a single step of a path that reads as it is, and no two alike. */
export function uploadNames(names: readonly string[]): string[] {
  const taken = new Set<string>();
  return names.map((name) => {
    const clean = cleanName(name);
    const [, stem, ending] = /^(.+?)(\.[^.]{1,16})?$/s.exec(clean)!;
    for (let number = 1; ; number++) {
      const end = `${number > 1 ? ` (${number})` : ""}${ending ?? ""}`;
      let start = [...stem!];
      while (utf8(start.join("") + end).length > 255) start = start.slice(0, -1);
      const unique = start.join("") + end;
      if (taken.has(unique)) continue;
      taken.add(unique);
      return unique;
    }
  });
}
