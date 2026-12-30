// The app for phones and the web: Chat, the account, settings and verification.
import { type JSX, mount, setColorScheme, signal, Storage, View } from "nsh";
import { Window } from "nsh/desktop";
import { Head } from "nsh/web";
import { applyPlatform } from "../../ui";
import { Notifications } from "../../ui/Notifications";
import type { Appearance, AppearanceSetting } from "../SettingsSheet";
import { restoreLanguage, t } from "../i18n";

const APPEARANCE = "chat.appearance";

export async function start(chat: (appearance: AppearanceSetting) => JSX.Element) {
  applyPlatform();
  const [saved] = await Promise.all([Storage.getItem(APPEARANCE), restoreLanguage()]);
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
          {chat({ value: appearance, set: setAppearance })}
          <Notifications />
        </View>
      )}
    </Window>
  ));
}
