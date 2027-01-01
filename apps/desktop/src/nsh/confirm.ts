import { createDialogQueue } from "../shared/lib/dialog-queue";
import { report } from "./session";
import { choose } from "./ui/alert";
import { t } from "./i18n";

interface Question {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel?: string;
  destructive?: boolean;
}

// A late answer after sign-out belongs to the old workspace.
let active: Question | undefined;
const queue = createDialogQueue<Question>((question) => {
  active = question;
  void present(question);
}, () => { active = undefined; });

async function present(question: Question) {
  let confirmed = false;
  try {
    confirmed = await choose({
      title: question.title, description: question.message, cancel: question.cancelLabel ?? t("common.cancel"),
      answers: [{ id: "confirm", label: question.confirmLabel, destructive: question.destructive }],
    }) === "confirm";
  } catch (error) {
    if (active === question) report(error);
  }
  if (active !== question) return;
  queue.answer(confirmed);
  queue.closed();
}

export const ask = queue.ask;
export const cancelConfirmations = queue.cancelAll;
