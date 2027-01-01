// The web addresses that a user writes in a message, for a model to read the pages.
import type { Message, MessagePart } from "./types";

/** As many as the service takes for one reply. */
const MOST = 5;
const LONGEST = 2048;
/** The service looks for each in the message as it is sent, in JSON: a double quote or a backslash would stand there in another form. */
const ADDRESS = /https?:\/\/[^\s<>"`\\^{}|\p{Cc}\p{Cf}\p{Cs}，。；：！？、（）「」『』【】《》“”‘’…]+/giu;
const CJK = String.raw`[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]`;
/** Chinese and Japanese go on right after an address. Letters of theirs that belong to one mostly follow a sign. */
const GOES_ON = new RegExp(`(?<=[A-Za-z0-9])${CJK}`, "u");

/** Without what ends the sentence around it, as in GitHub's Markdown. */
function trimmed(address: string): string {
  for (;;) {
    const last = address.at(-1)!;
    const open = { ")": "(", "]": "[" }[last];
    const closes = open && address.split(last).length > address.split(open).length;
    if (!closes && !/[.,;:!?*_~']/.test(last)) return address;
    address = address.slice(0, -1);
  }
}

export interface Link {
  /** As it would be opened. */
  link: string;
  /** Where nobody can tell for certain whether the letters right behind it belong to it: the address with them. */
  longer?: string;
}

const canOpen = (link: string) => link.length <= LONGEST && URL.canParse(link) && Boolean(new URL(link).host);

/** The addresses in the user's own words, in order. What they quote was written by somebody else, however it is marked. */
export function linksIn(text: string): Link[] {
  const own = text.split("\n").filter((line) => !/^\s*>/.test(line)).join("\n").match(ADDRESS) ?? [];
  const links = own.flatMap((found): Link[] => {
    const cut = GOES_ON.exec(found)?.index;
    const link = trimmed(found.slice(0, cut));
    if (!canOpen(link)) return [];
    const longer = trimmed(found);
    // No site has a name of Chinese letters right behind Latin ones, so behind the name alone it is certain.
    const unclear = cut !== undefined && /^https?:\/\/[^/?#]+[/?#]/i.test(link) && canOpen(longer);
    return [unclear ? { link, longer } : { link }];
  });
  return links.filter(({ link }, index) => links.findIndex((other) => other.link === link) === index);
}

/** One with a name or password in it is never opened: the service takes none. */
export const isRefused = (link: string): boolean => { const { username, password } = new URL(link); return Boolean(username || password); };

/** A field with one of these names is a secret, however short. */
const PASSWORDS = /^(?:pass|password|passwd|pwd|passcode|passphrase|passwort|pin|secret|otp)$/;
/** These are, unless there is hardly anything in them. */
const KEYS = /^(?:token|key|sig|signature|auth|authorization|code|credentials?|jwt|session|sid|sas|ticket|invite|access|hash|nonce|otk)$/;
/** The same where the words of a name are not told apart, as in `accesskey` or `jsessionid`. */
const ENDINGS = /(?:token|key|signature|secret|password|sessionid|sessid|sid)$/;
/** Behind these a path goes on with what only the one it was sent to should have. */
const ONCE = /^(?:reset|invite|invitation|join|verify|verification|confirm|magic|activate|unsubscribe|login|signin|share|shared|s)$/i;
/** Behind these there is the public name of a state of some code. */
const CODE = /\/(?:commits?|blob|tree|raw|blame|compare|rev|revision|changeset)\/$/i;

const decoded = (text: string) => { try { return decodeURIComponent(text); } catch { return text; } };

function isSecretField(name: string, value: string): boolean {
  const words = name.replace(/([a-z\d])([A-Z])/g, "$1-$2").toLowerCase().split(/[^a-z\d]+/).filter(Boolean);
  if (!value) return false;
  return words.some((word) => PASSWORDS.test(word)) || (value.length >= 4 && (words.some((word) => KEYS.test(word)) || ENDINGS.test(words.join(""))));
}

/**
 * Whether whoever has the address may get at something with it. It cannot be told for
 * certain, so it rather says yes once too often: then the user is asked.
 */
export function mayHoldSecret(link: string): boolean {
  if (isRefused(link)) return true;
  const { pathname, search } = new URL(link);
  const path = decoded(pathname);
  const fields = [...new URLSearchParams(search)];
  // Fields can stand in a path too, as in `;jsessionid=…`, and behind a sign that was written as a number.
  for (const [, name, value] of path.matchAll(/([\w.[\]-]+)=([^;&?/]*)/g)) fields.push([name!, value!]);
  if (fields.some(([name, value]) => isSecretField(name, value) || (/^https?:/i.test(value) && URL.canParse(value) && mayHoldSecret(value)))) return true;
  const steps = path.split("/");
  if (steps.some((step, index) => ONCE.test(steps[index - 1] ?? "") && step.length >= 4 && /\d|[a-z][A-Z]/.test(step))) return true;
  for (const text of [path, decoded(search)]) {
    for (const { 0: piece, index } of text.matchAll(/[\w-]{16,}/g)) {
      if (CODE.test(text.slice(0, index)) && /^[\da-f]+$/i.test(piece)) continue;
      const long = piece.split(/[-_]/).some((part) => part.length >= 16 && /\d/.test(part) && /[a-z]/i.test(part));
      const mixed = piece.length >= 20 && /[a-z]/.test(piece) && /[A-Z]/.test(piece) && /\d/.test(piece);
      if (long || mixed || /[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/i.test(piece)) return true;
    }
  }
  return false;
}

/** The links of a question that the reply does not say anything about having opened. */
export function unreadLinks(links: readonly string[], parts: readonly MessagePart[]): string[] {
  const opened = new Set(parts.flatMap((part) => part.type === "page" ? sameAs(part.address) : []));
  return links.filter((link) => !opened.has(sameAs(link)));
}
const sameAs = (link: string) => { if (!URL.canParse(link)) return link; const url = new URL(link); url.hash = ""; return url.href; };

/** What a model may read for the next reply: the addresses that were to be opened when their messages were sent, the newest first. */
export function offeredLinks(messages: readonly Message[]): string[] | undefined {
  const links = messages.toReversed().flatMap((message) => message.role === "user" && !message.erased ? message.links ?? [] : []);
  return links.length ? [...new Set(links)].slice(0, MOST) : undefined;
}

/** The site of an address, without its `www.`. */
export const siteOf = (address: string): string => URL.canParse(address) ? new URL(address).host.replace(/^www\./, "") : "";
