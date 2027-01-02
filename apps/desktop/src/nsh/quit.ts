import { effect } from "nsh";
import { Application } from "nsh/desktop";
import { t } from "./i18n";
import { bringForward } from "./settings-window";
import { confirmed } from "./ui/alert";

let asks: (() => Promise<boolean>) | undefined;
/** Whether the user lets the app quit. It only asks where words would be lost. */
export const mayQuit = async () => !asks || asks();
/** Asks before the app quits while something is `unsafe`. Closing the window only hides it, so that loses nothing. */
export const guardClose = (unsafe: () => boolean) => void effect(() => {
  if (!unsafe()) return;
  asks = async () => {
    await bringForward("main")?.catch(console.error);
    return confirmed({ title: t("quit.title"), description: t("quit.text"), confirm: t("menus.quit", { app: "Phala" }), cancel: t("common.cancel") });
  };
  const stop = Application.on("quitRequest", async () => await mayQuit() ? Application.quit() : Application.cancelQuitRequest());
  return () => { stop(); asks = undefined; };
});
