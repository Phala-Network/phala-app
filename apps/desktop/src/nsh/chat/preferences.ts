// How this device shows the chat and takes text.
import { batch, effect, fontScale, lifecycle, platform, setFontScale, untracked } from "nsh";
import { deviceChoice } from "../device-choice";
import { language } from "../language";
import { replyNotices } from "./reply-notice";

const SCALES = { default: 1, small: 0.875, large: 1.15, larger: 1.3 };

/** On top of the system's text size. */
export const textSize = deviceChoice("chat.textSize", ["default", "small", "large", "larger"]);

/** What Enter does in the message field, where there is a keyboard. */
export const enterKey = deviceChoice("chat.enter", ["send", "newline"]);
/** Phones keep it for lines. */
export const enterSends = () => platform.desktop && enterKey.value() === "send";

/** Whether keys pressed in any app open the ask window. Some Linux desktops ask the user when an app wants that, so there it waits to be wanted. */
export const askAnywhere = deviceChoice("chat.askAnywhere", platform.os === "linux" ? ["off", "on"] : ["on", "off"]);

/** Minutes away from the app after which it asks who holds the phone. */
export const lockAfter = deviceChoice("chat.lock", ["off", "1", "5", "15", "60"]);

/** Call it before the first page shows, and keep it for as long as the app runs. */
export async function restorePreferences() {
  await Promise.all([language.restore(), textSize.restore(), enterKey.restore(), askAnywhere.restore(), lockAfter.restore(), replyNotices.restore()]);
  effect(() => {
    const scale = SCALES[textSize.value()];
    // The user may have been in the system's settings. An own scale hides a change made there.
    if (lifecycle() === "background") return;
    batch(() => {
      setFontScale("system");
      if (scale !== 1) setFontScale(untracked(fontScale) * scale);
    });
  });
}
