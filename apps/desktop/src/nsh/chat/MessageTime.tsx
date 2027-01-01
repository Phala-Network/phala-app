// When a message was written: beside what can be done with it, and by touch in its menu.
import { Text } from "nsh";
import type { Message } from "./engine/types";
import { inLanguage } from "../../shared/lib/intl";

const format = inLanguage((language) => new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "short" }));
type Written = Pick<Message, "createdAt" | "undated">;
/** Nothing where nobody knows it, as in some files that chats are read from. */
export const messageTime = ({ createdAt, undated }: Written) => undated || Number.isNaN(new Date(createdAt).valueOf()) ? undefined : format().format(createdAt);

/** Where a pointer or the keyboard is at the message. A finger finds it in the menu, as the row has no room there. */
export function MessageTime(props: { message: Written }) {
  return <If when={messageTime(props.message)}>{(time) => <Text class="px-2 text-xs text-muted-foreground opacity-0 group-hover/message:opacity-100 group-focus-within/message:opacity-100 pointer-coarse:hidden">{time()}</Text>}</If>;
}
