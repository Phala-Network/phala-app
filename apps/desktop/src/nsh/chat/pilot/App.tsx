// The app for phones and the web: Chat, the account, settings and verification.
// Until the service exists it only runs with sample replies.
import { mount, setColorScheme, signal, Storage, View } from "nsh";
import { Window } from "nsh/desktop";
import { Notifications } from "../../ui/Notifications";
import type { Appearance } from "../SettingsSheet";
import { ChatDemo, readChoices } from "./Demo";

const APPEARANCE = "chat.appearance";

const [{ model }, saved] = await Promise.all([readChoices(), Storage.getItem(APPEARANCE)]);
const appearance = signal<Appearance>(saved === "light" || saved === "dark" ? saved : "system");
setColorScheme(appearance());
const setAppearance = (value: Appearance) => {
  appearance.set(value);
  setColorScheme(value);
  void Storage.setItem(APPEARANCE, value);
};
mount(() => (
  <Window id="main">
    {() => (
      <View class="flex-1">
        <ChatDemo model={model} appearance={{ value: appearance, set: setAppearance }} />
        <Notifications />
      </View>
    )}
  </Window>
));
