// The web addresses that a user writes in a message, for a model to read the pages.
import { passagesOf } from "./quote";
import type { Message } from "./types";

/** As many as the service takes for one reply. */
const MOST = 5;
const LONGEST = 2048;
/** The service looks for each in the message as it is sent, in JSON: a quote or a backslash would stand there in another form. */
const ADDRESS = /https?:\/\/[^\s<>"'`\\^{}|\p{Cc}\p{Cf}\p{Cs}，。；：！？、（）「」『』【】《》“”‘’…]+/giu;
const CJK = String.raw`[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]`;
/** Chinese and Japanese go on right after an address. Letters of theirs that belong to one follow a sign. */
const GOES_ON = new RegExp(`(?<=[A-Za-z0-9])${CJK}`, "u");

/** Without what ends the sentence around it, as in GitHub's Markdown. */
function trimmed(address: string): string {
  for (;;) {
    const last = address.at(-1)!;
    const open = { ")": "(", "]": "[" }[last];
    const closes = open && address.split(last).length > address.split(open).length;
    if (!closes && !/[.,;:!?*_~]/.test(last)) return address;
    address = address.slice(0, -1);
  }
}

/** The addresses in the user's own words, in order. What they quote comes from a reply. */
export function linksIn(text: string): string[] {
  const own = passagesOf(text).filter(({ quote }) => !quote).flatMap((passage) => passage.text.match(ADDRESS) ?? []);
  const links = own.map((found) => trimmed(found.slice(0, GOES_ON.exec(found)?.index))).filter((link) => link.length <= LONGEST && URL.canParse(link) && new URL(link).host);
  return [...new Set(links)];
}

const SECRET_NAME = /(?:^|[-_.])(?:token|api-?key|key|sig|signature|secret|password|passwd|pwd|auth|code|credential|jwt|session)$/i;

/** Whether whoever has the address may get at something with it: it has a field named like a secret, or a long piece that looks like one, as shared documents have. It may be wrong both ways. */
export function mayHoldSecret(link: string): boolean {
  const { username, password, pathname, search, searchParams } = new URL(link);
  return Boolean(username || password)
    || [...searchParams].some(([name, value]) => value.length >= 8 && SECRET_NAME.test(name))
    || (pathname + search).split(/[^\w-]/).some((piece) => piece.length >= 20 && /[a-z]/.test(piece) && /[A-Z]/.test(piece) && /\d/.test(piece));
}

/** What a model may read for the next reply: the addresses that were to be opened when their messages were sent, the newest first. */
export function offeredLinks(messages: readonly Message[]): string[] | undefined {
  const links = messages.toReversed().flatMap((message) => message.role === "user" && !message.erased ? message.links ?? [] : []);
  return links.length ? [...new Set(links)].slice(0, MOST) : undefined;
}

/** The site of an address, without its `www.`. */
export const siteOf = (address: string): string => URL.canParse(address) ? new URL(address).host.replace(/^www\./, "") : "";
