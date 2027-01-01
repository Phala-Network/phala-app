/** A file name that reads as it is: marks that turn the direction of text can make `fdp.exe` look like `exe.pdf`. */
export const cleanName = (name: string): string => name.replace(/[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069/\\]/gu, "_").trim().replace(/^\.+$/, "") || "file";
