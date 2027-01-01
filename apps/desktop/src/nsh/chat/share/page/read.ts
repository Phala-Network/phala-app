// Gets the copy that a link leads to, and opens it on this device.
import type { TextKey } from "../../i18n";
import { type Bytes, readAll } from "../../service/bytes";
import { NewerCopy, type SharedChat, unpack } from "../copy";
import { openCopy, secretOf, shareId } from "../link";

/** Long enough for the largest copy over a slow connection. */
const PATIENCE = 5 * 60_000;

/** Why there is nothing to read. */
export type Trouble = "incomplete" | "gone" | "damaged" | "newer" | "busy" | "unreachable";
export const textOfTrouble = (trouble: Trouble): { title: TextKey; about: TextKey } => ({ title: `share.page.${trouble}`, about: `share.page.${trouble}About` });

export type Reading = { id?: string } & ({ chat: SharedChat } | { trouble: Trouble });

/** Any of the services has it. Only the id leaves this device. */
async function fetchCopy(services: readonly string[], id: string): Promise<Bytes | Trouble> {
  let trouble: Trouble = "unreachable";
  for (const service of services) {
    try {
      const answer = await fetch(new URL(`/v1/shares/${id}/content`, service), { credentials: "omit", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(PATIENCE) });
      if (answer.ok && answer.body) return await readAll(answer.body);
      if (answer.status === 404) return "gone";
      if (answer.status === 429) trouble = "busy";
    } catch {
      // The next one may answer.
    }
  }
  return trouble;
}

export async function readLink(address: string, services: readonly string[]): Promise<Reading> {
  const secret = secretOf(address);
  if (!secret) return { trouble: "incomplete" };
  const id = await shareId(secret);
  const sealed = await fetchCopy(services, id);
  if (typeof sealed === "string") return { id, trouble: sealed };
  try {
    const chat = unpack(await openCopy(secret, sealed));
    // The service could go on giving it out.
    return chat.expiresAt <= Date.now() ? { id, trouble: "gone" } : { id, chat };
  } catch (error) {
    return { id, trouble: error instanceof NewerCopy ? "newer" : "damaged" };
  }
}
