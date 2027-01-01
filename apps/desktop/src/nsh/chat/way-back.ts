// What a question about a deletion says of the way back. `service/chats.test.ts` holds it against what happens.
import { sentences, t, type TextKey } from "./i18n";

export const SAYS = {
  chat: ["delete.how", "delete.links"],
  message: ["delete.how", "delete.links"],
  /** The question itself speaks of the links, or they ended with the bin. */
  chats: ["delete.how"],
  project: ["delete.how"],
  computer: ["delete.how"],
  /** Taken out of a project, which is not deleted. */
  projectFile: ["project.fileFinal"],
  /** All chats with their key. */
  vault: ["delete.final"],
} satisfies Record<string, readonly TextKey[]>;

export const wayBack = (what: keyof typeof SAYS) => sentences(...SAYS[what].map((key) => t(key)));
