// Questions in the platform's own alert.
import { platform } from "nsh";
import { AlertDialog, type AlertDialogAction } from "nsh/base";
import { askChoice } from "./Choices";

export interface Answer<Id extends string> {
  id: Id;
  label: string;
  destructive?: boolean;
}

/** Asks for one of the answers. `undefined` when the user wants none. Return never chooses a destructive one, nor does Escape. */
export async function choose<Id extends string>(question: { title: string; description: string; cancel: string; answers: readonly Answer<Id>[] }): Promise<Id | undefined> {
  const cancel: AlertDialogAction = { label: question.cancel, role: "cancel", id: "cancel" };
  const answers = question.answers.map(({ id, label, destructive }): AlertDialogAction => ({ id, label, role: destructive ? "destructive" : "default" }));
  const destructive = question.answers.some((answer) => answer.destructive);
  // The one a browser gets from NSH takes no colours of the app, and is narrow for several answers.
  if (platform.os === "web") {
    const chosen = await askChoice({ ...question, actions: answers });
    return question.answers.find(({ id }) => id === chosen)?.id;
  }
  const { action } = await AlertDialog.show({
    title: question.title, description: question.description,
    // Windows has the way out at the right. As a plain action it is the one Return presses, and Escape closes the alert.
    ...(platform.os === "windows"
      ? { actions: [...answers, destructive ? { ...cancel, role: "default" } : cancel], closeOnEscape: true }
      : { actions: [cancel, ...answers] }),
  });
  return question.answers.find(({ id }) => id === action)?.id;
}

/** Asks before something that cannot be undone. */
export const confirmed = async ({ confirm, ...question }: { title: string; description: string; confirm: string; cancel: string }) =>
  await choose({ ...question, answers: [{ id: "confirm", label: confirm, destructive: true }] }) === "confirm";

/** Whether the platform's alert has a field, for `ask`. Windows and Linux have none. */
export const canAsk = platform.os === "ios" || platform.os === "android" || platform.os === "macos";

/** Asks for a short text. `undefined` when the user changed their mind. */
export async function ask(question: { title: string; label: string; value: string; confirm: string; cancel: string }): Promise<string | undefined> {
  const { action, value } = await AlertDialog.show({
    title: question.title,
    input: { defaultValue: question.value, placeholder: question.label, selectTextOnFocus: true, required: true },
    actions: [{ label: question.cancel, role: "cancel", id: "cancel" }, { label: question.confirm, id: "confirm" }],
  });
  return action === "confirm" ? value ?? undefined : undefined;
}
