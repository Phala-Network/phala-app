// Words of the shared controls in each language.
import { addTranslations, t } from "nsh/i18n";

addTranslations({
  en: { "ui.close": "Close", "ui.done": "Done", "ui.dismiss": "Dismiss" },
  zh: { "ui.close": "关闭", "ui.done": "完成", "ui.dismiss": "关闭提示" },
});
export const labels = { close: () => t("ui.close"), done: () => t("ui.done"), dismiss: () => t("ui.dismiss") };
