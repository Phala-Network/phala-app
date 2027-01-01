// Questions in the system's own alert, or in ours where it has none.
import { platform } from "nsh";
import { AlertDialog, type AlertDialogAction } from "nsh/base";
import { askChoice } from "./Choices";

export interface Answer<Id extends string> {
  id: Id;
  label: string;
  destructive?: boolean;
}

/** Whether the system has an alert, with a field for `ask`. Elsewhere NSH only draws one, in colours of its own, so there it is ours. */
export const canAsk = platform.os === "ios" || platform.os === "android" || platform.os === "macos";

/** Asks for one of the answers. `undefined` when the user wants none. Return never chooses a destructive one, nor does Escape. */
export async function choose<Id extends string>(question: { title: string; description: string; /** What goes for every such question, below the rest and quieter. */ note?: string; cancel: string; answers: readonly Answer<Id>[] }): Promise<Id | undefined> {
  const { title, description, note, cancel } = question;
  const actions = question.answers.map(({ id, label, destructive }): AlertDialogAction => ({ id, label, role: destructive ? "destructive" : "default" }));
  const chosen = canAsk
    ? (await AlertDialog.show({ title, description: note ? `${description}\n\n${note}` : description, closeOnEscape: true, actions: [{ label: cancel, role: "cancel", id: "cancel" }, ...actions] })).action
    : await askChoice({ title, description, note, cancel, actions });
  return question.answers.find(({ id }) => id === chosen)?.id;
}

/** Asks before something that cannot be undone. */
export const confirmed = async ({ confirm, ...question }: { title: string; description: string; note?: string; confirm: string; cancel: string }) =>
  await choose({ ...question, answers: [{ id: "confirm", label: confirm, destructive: true }] }) === "confirm";

/** Asks for a short text. `undefined` when the user changed their mind. */
export async function ask(question: { title: string; label: string; value: string; confirm: string; cancel: string }): Promise<string | undefined> {
  const { action, value } = await AlertDialog.show({
    closeOnEscape: true,
    title: question.title,
    input: { defaultValue: question.value, placeholder: question.label, selectTextOnFocus: true, required: true },
    actions: [{ label: question.cancel, role: "cancel", id: "cancel" }, { label: question.confirm, id: "confirm" }],
  });
  return action === "confirm" ? value ?? undefined : undefined;
}
