// The app for phones and the web: Chat, the account, settings and verification.
import { type JSX, mount, setColorScheme, View } from "nsh";
import { Window } from "nsh/desktop";
import { Head } from "nsh/web";
import { applyPlatform } from "../../ui";
import { Notifications } from "../../ui/Notifications";
import { deviceChoice } from "../device-choice";
import { t } from "../i18n";
import { restorePreferences } from "../preferences";
import type { AppearanceSetting } from "../SettingsSheet";

const appearance = deviceChoice("chat.appearance", ["system", "light", "dark"], setColorScheme);

export async function start(chat: (appearance: AppearanceSetting) => JSX.Element) {
  applyPlatform();
  await Promise.all([appearance.restore(), restorePreferences()]);
  mount(() => (
    <Window id="main">
      {() => (
        <View class="flex-1">
          {/* A screen reader takes its voice from the page's language. */}
          <Head lang={t("language.tag")} />
          {chat(appearance)}
          <Notifications />
        </View>
      )}
    </Window>
  ));
}
