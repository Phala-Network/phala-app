// Questions in the platform's own alert.
import { platform } from "nsh";
import { AlertDialog, type AlertDialogAction } from "nsh/base";

/** Asks before something that cannot be undone. Return and Escape never choose it. */
export async function confirmed(question: { title: string; description: string; confirm: string; cancel: string }): Promise<boolean> {
  const cancel: AlertDialogAction = { label: question.cancel, role: "cancel", id: "cancel" };
  const confirm: AlertDialogAction = { label: question.confirm, role: "destructive", id: "confirm" };
  const { action } = await AlertDialog.show({
    title: question.title, description: question.description,
    // Windows has the way out at the right. As a plain action it is the one Return presses, and Escape closes the alert.
    ...(platform.os === "windows"
      ? { actions: [confirm, { ...cancel, role: "default" }], closeOnEscape: true }
      : { actions: [cancel, confirm] }),
  });
  return action === "confirm";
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
