// What the user wants remembered across chats. After a question the model is
// asked, in a run that is not stored, what of it to keep: as LibreChat's memory
// agent does, but with the user's own words only, so that no file, quote or web
// page can put anything into the list.
import { passagesOf } from "./quote";
import type { Memory } from "./types";

export const MAX_MEMORIES = 100;
export const MAX_MEMORY = 300;

const ASK = `You keep a short list of lasting facts about a user, for use in later chats. The next message is what the user wrote in a chat. Do not answer it. Decide what it adds to the list.

Keep only what the user says about themselves or how they want to be answered, and only if it will still matter in other chats weeks from now. Keep whatever they ask you to remember. Most messages add nothing.
Never keep passwords, keys or numbers of cards and documents. Keep health, religion, politics, sexuality or crime only if the user asks you to remember it.

Answer with these lines and nothing else, each fact as one short sentence in the user's language:
ADD <fact>
CHANGE <number> <fact>   when a fact on the list is no longer right
NONE   when there is nothing to keep`;

const listed = (memories: readonly Memory[]) => memories.map(({ text }, index) => `${index + 1}. ${text}`).join("\n");

export const askMemory = (memories: readonly Memory[]) => `${ASK}\n\nThe list now:\n${listed(memories) || "(empty)"}`;

/** For the sample service. */
export const isMemoryAsk = (instructions = "") => instructions.startsWith(ASK);

/** What of a message is the user's own. */
export const ownWords = (text: string) => passagesOf(text).filter(({ quote }) => !quote).map((passage) => passage.text).join("\n\n");

/** The list with what the model answered about `asked`, the list as it was then. The same list when it is nothing. */
export function withAnswer(memories: readonly Memory[], answer: string, make: (text: string) => Memory, asked = memories): readonly Memory[] {
  let next = memories;
  for (const line of answer.split("\n")) {
    const [, change, said = ""] = /^\s*(?:ADD|CHANGE\s+(\d+)\.?)\s+(.+?)\s*$/.exec(line) ?? [];
    if (!said || said.length > MAX_MEMORY || next.some(({ text }) => text === said)) continue;
    const old = change === undefined ? undefined : asked[Number(change) - 1];
    if (change !== undefined && !old) continue;
    // What replaces one deleted meanwhile is new.
    if (old && memories.some(({ id }) => id === old.id)) next = next.map((memory) => memory.id === old.id ? make(said) : memory);
    else if (next.length < MAX_MEMORIES) next = [...next, make(said)];
  }
  return next;
}

/** What every reply is told. */
export const memoryText = (memories: readonly Memory[]) => memories.length
  ? `What you remember about the user from earlier chats. Use it only where it helps. The user changes this list in the settings, you cannot.\n${memories.map(({ text }) => `- ${text}`).join("\n")}` : "";
