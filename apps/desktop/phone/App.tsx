// The phone app: Chat, the account, settings and verification, with what the
// phone itself does from ext/phone-host. It has no proxy.
// Until the service exists it only runs with sample replies.
import { mount, setColorScheme, signal, Storage, View } from "nsh";
import { restoreLanguage } from "./src/nsh/chat/i18n";
import { ChatDemo, readChoices } from "./src/nsh/chat/pilot/Demo";
import type { Appearance } from "./src/nsh/chat/SettingsSheet";
import { Notifications } from "./src/nsh/ui/Notifications";
import { shareFile } from "./src/phone/files";

const APPEARANCE = "chat.appearance";

const [{ model }, saved] = await Promise.all([readChoices(), Storage.getItem(APPEARANCE), restoreLanguage()]);
const appearance = signal<Appearance>(saved === "light" || saved === "dark" ? saved : "system");
setColorScheme(appearance());
const setAppearance = (value: Appearance) => {
  appearance.set(value);
  setColorScheme(value);
  void Storage.setItem(APPEARANCE, value);
};

mount(() => (
  <View class="flex-1">
    <ChatDemo model={model} appearance={{ value: appearance, set: setAppearance }} saveFile={shareFile} />
    <Notifications />
  </View>
));
