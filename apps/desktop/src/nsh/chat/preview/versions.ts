// Which files of a chat are versions of one file. A model names what it gives by its path on the computer, so the
// same path is the same file. Names say nothing: two folders can each have a data.png.
import { uploadNames } from "../engine/names";
import { attachmentsOf } from "../engine/tree";
import type { Attachment, GivenFile, Message } from "../engine/types";

export interface FileVersion { message: Message; id: string; file: GivenFile | Attachment }

/** A file by its message and its id there. */
export const fileKey = (messageId: string, id: string | undefined) => `${messageId} ${id}`;

/** From the root on. The computer takes the others from `/workspace`. */
function wholePath(path: string): string {
  const steps: string[] = [];
  for (const step of (path.startsWith("/") ? path : `/workspace/${path}`).split("/")) {
    if (step === "..") steps.pop();
    else if (step && step !== ".") steps.push(step);
  }
  return `/${steps.join("/")}`;
}

/**
 * For each file that models gave in the chat as it is shown, all its versions, oldest first. What the user attached is
 * the first one if the model worked on that upload itself. Where two uploads had its name nobody knows which it was.
 */
export function fileVersions(messages: readonly Message[]): ReadonlyMap<string, readonly FileVersion[]> {
  const found = new Map<string, FileVersion[]>();
  const byPath = new Map<string, FileVersion[]>();
  const uploads = new Map<string, FileVersion[]>();
  for (const message of messages) {
    if (message.erased) continue;
    if (message.role === "user") {
      for (const file of attachmentsOf(message)) {
        // Pictures are not put on the computer.
        if (file.type !== "file") continue;
        const path = `/workspace/uploads/${uploadNames([file.name])[0]!}`;
        uploads.set(path, [...uploads.get(path) ?? [], { message, id: file.id, file }]);
      }
      continue;
    }
    for (const part of message.parts) {
      const file = part.type === "tool" ? part.output?.file : undefined;
      if (part.type !== "tool" || !file?.blob || part.shortened || typeof part.input.path !== "string") continue;
      const path = wholePath(part.input.path), before = uploads.get(path);
      let all = byPath.get(path);
      if (!all) {
        byPath.set(path, all = before?.length === 1 ? [...before] : []);
        for (const { message, id } of all) found.set(fileKey(message.id, id), all);
      }
      all.push({ message, id: file.blob, file });
      found.set(fileKey(message.id, file.blob), all);
    }
  }
  return found;
}

/** What the page showed at one moment: the open file, its versions and the messages. */
export interface Seen { open: string; versions: readonly string[]; messages: readonly string[] }

const goesOn = (before: readonly string[], now: readonly string[]) => before.every((one, index) => one === now[index]);

/** Whether the open file has a new version to go on to: it was the newest one, and the chat only went on since. */
export const hasNewer = (before: Seen | undefined, now: Seen): boolean => before?.open === now.open && before.versions.at(-1) === before.open
  && now.versions.length > before.versions.length && goesOn(before.versions, now.versions) && goesOn(before.messages, now.messages);
