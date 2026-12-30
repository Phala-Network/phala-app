// Questions in the platform's own alert.
import { platform } from "nsh";
import { AlertDialog, type AlertDialogAction } from "nsh/base";
import { askChoice } from "./Choices";

/** Asks before something that cannot be undone. Return and Escape never choose it. */
export async function confirmed({ confirm, ...question }: { title: string; description: string; confirm: string; cancel: string }): Promise<boolean> {
  return await choice({ ...question, actions: [{ id: "confirm", label: confirm, role: "destructive" }] }) === "confirm";
}

/** Asks which of several actions, or none: `undefined`. Return and Escape choose none. */
export async function choice<Id extends string>(question: { title: string; description: string; actions: readonly (AlertDialogAction & { id: Id })[]; cancel: string }): Promise<Id | undefined> {
  const { actions } = question;
  if (platform.os === "web" && actions.length > 1) {
    const chosen = await askChoice(question);
    return actions.find(({ id }) => id === chosen)?.id;
  }
  const cancel: AlertDialogAction = { label: question.cancel, role: "cancel", id: "cancel" };
  const { action } = await AlertDialog.show({
    title: question.title, description: question.description,
    // Windows has the way out at the right. As a plain action it is the one Return presses, and Escape closes the alert.
    ...(platform.os === "windows"
      ? { actions: [...actions, { ...cancel, role: "default" }], closeOnEscape: true }
      : { actions: [cancel, ...actions] }),
  });
  return actions.find(({ id }) => id === action)?.id;
}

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
