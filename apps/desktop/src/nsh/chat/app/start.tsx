// The app for phones and the web: Chat, the account, settings and verification.
// Until the service exists it only runs with sample replies.
import { mount, setColorScheme, signal, Storage, View } from "nsh";
import { Window } from "nsh/desktop";
import { Head } from "nsh/web";
import { applyPlatform } from "../../ui";
import { Notifications } from "../../ui/Notifications";
import type { Appearance } from "../SettingsSheet";
import { restoreLanguage, t } from "../i18n";
import type { ChatHost } from "../store";
import { ChatDemo, readChoices } from "../demo/Demo";

const APPEARANCE = "chat.appearance";

/** `host` is what this platform does for the chat. */
export async function start(host: ChatHost) {
  applyPlatform();
  const [{ model }, saved] = await Promise.all([readChoices(), Storage.getItem(APPEARANCE), restoreLanguage()]);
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
          {/* A screen reader takes its voice from the page's language. */}
          <Head lang={t("language.tag")} />
          <ChatDemo host={host} model={model} appearance={{ value: appearance, set: setAppearance }} />
          <Notifications />
        </View>
      )}
    </Window>
  ));
}
