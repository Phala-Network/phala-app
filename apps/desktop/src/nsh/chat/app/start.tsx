// The app for phones and the web: Chat, the account, settings and verification.
// Until the service exists it only runs with sample replies.
import { mount, setColorScheme, View } from "nsh";
import { Window } from "nsh/desktop";
import { Head } from "nsh/web";
import { applyPlatform } from "../../ui";
import { Notifications } from "../../ui/Notifications";
import { AppLock } from "../AppLock";
import { deviceChoice } from "../device-choice";
import { t } from "../i18n";
import { restorePreferences } from "../preferences";
import type { ChatHost } from "../store";
import { ChatDemo, readChoices } from "../demo/Demo";

const appearance = deviceChoice("chat.appearance", ["system", "light", "dark"], setColorScheme);

/** `host` is what this platform does for the chat. */
export async function start(host: ChatHost) {
  applyPlatform();
  const [{ model }] = await Promise.all([readChoices(), appearance.restore(), restorePreferences()]);
  const chat = () => <ChatDemo host={host} model={model} appearance={appearance} />;
  mount(() => (
    <Window id="main">
      {() => (
        <View class="flex-1">
          {/* A screen reader takes its voice from the page's language. */}
          <Head lang={t("language.tag")} />
          {host.lock ? <AppLock user={host.lock}>{chat}</AppLock> : chat()}
          <Notifications />
        </View>
      )}
    </Window>
  ));
}
