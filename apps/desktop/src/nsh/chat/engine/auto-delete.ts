// When chats are deleted by themselves. The service does it, and learns only the date of each chat.
import type { Conversation } from "./types";

const DAY = 24 * 60 * 60 * 1000;
const midnightAfter = (time: number) => Math.ceil(time / DAY) * DAY;

type Dated = Pick<Conversation, "updatedAt" | "deleteAt">;

/** So many days after the last message, but at least one day ahead, so that a wrong clock destroys nothing at once. Rounded to a day, as the service sees it. */
export const deleteDate = ({ updatedAt }: Dated, days: number | undefined, now: number): number | null =>
  days ? midnightAfter(Math.max(updatedAt + days * DAY, now + DAY)) : null;

/** Whether the last message is that old already. */
export const overdue = ({ updatedAt }: Dated, days: number, now: number) => updatedAt + days * DAY <= now;

/**
 * Whether a chat's date is what the setting asks for. The date of an old chat was
 * set a day ahead when that was done: setting it again each day would keep the chat forever.
 */
export function dateFits(chat: Dated, days: number | undefined, now: number): boolean {
  if (!days || !chat.deleteAt) return !days && !chat.deleteAt;
  return chat.deleteAt >= midnightAfter(chat.updatedAt + days * DAY) && chat.deleteAt <= deleteDate(chat, days, now)!;
}
