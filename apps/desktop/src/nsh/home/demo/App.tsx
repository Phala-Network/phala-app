// The desktop app with sample data, in a browser: scripts/stage-home.mjs makes an app of it.
// Its address chooses what it shows: ?scene=off&theme=dark&lang=zh. &phase=reconnecting is any state of protection. &page=overview opens a page, an empty &page= opens it as if for the first time. The language en-XA is made up, see pseudo.ts.
import { host, View } from "nsh";
import { ChatDemo, readChoices } from "../../chat/demo/Demo";
import { restorePreferences } from "../../chat/preferences";
import { drawPdf } from "../../chat/documents/pdf-pages-web";
import { readPdf } from "../../chat/documents/pdf-web";
import { shrinkPicture } from "../../chat/picture-web";
import { openDevice } from "../../chat/device-web";
import { voices } from "../../chat/read-aloud-web";
import { chatMenu } from "../../chat/shortcuts";
import { speech } from "../../chat/speech-web";
import { language } from "../../language";
import { appearance, lastPage, restorePlace, saveAppearance } from "../../session";
import { start } from "../../shell";
import { Badge } from "../../ui";
import { t } from "../../i18n";
import { Home } from "../Home";
import { showPseudo } from "./pseudo";
import { SCENES, setScene } from "./service";

async function preview() {
  const { searchParams } = new URL(String(await host.call("page.address")));
  const chosen = SCENES.find((scene) => scene === searchParams.get("scene")) ?? "home";
  const theme = (["light", "dark"] as const).find((known) => known === searchParams.get("theme")) ?? "system";
  const lang = (["en", "zh"] as const).find((known) => known === searchParams.get("lang"));
  if (lang) language.set(lang); else await language.restore();
  const [{ model }] = await Promise.all([readChoices(), restorePreferences(), restorePlace()]);
  const asked = searchParams.get("page");
  if (asked !== null) lastPage.set(asked);
  if (searchParams.get("lang") === "en-XA") showPseudo();
  setScene(chosen, theme, searchParams.get("phase"));
  start({
    menu: chatMenu, tray: () => () => ({ label: "" }),
    home: (props) => <Home {...props} corner={() => <View class="mr-2"><Badge tone="warning" text={t("home.sample")} /></View>} />,
    view: (props) => (
      <ChatDemo signedIn={chosen !== "first" && chosen !== "old"} model={model} active={props.active} show={props.show} host={{ readPdf, drawPdf, shrinkPicture, openDevice, speech, voices }}
        appearance={{ value: () => appearance() ?? "system", set: (value) => void saveAppearance(value) }} />
    ),
  });
}

void preview();
