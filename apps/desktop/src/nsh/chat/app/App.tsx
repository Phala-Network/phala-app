// The web app. scripts/stage-chat.mjs writes the entry that calls it with the settings of a service.
import { effect, host } from "nsh";
import { Button, icons } from "../../ui";
import { notify } from "../../ui/Notifications";
import { Chat } from "../Chat";
import { setCodeColors } from "../code-colors";
import { workerColors } from "../code-colors-web";
import { deviceTrouble, openDevice, releaseValues, vaultDevice } from "../device-web";
import { guardClose } from "../close-web";
import { drawPdf } from "../documents/pdf-pages-web";
import { readPdf } from "../documents/pdf-web";
import { shrinkPicture } from "../picture-web";
import { passkeysOf } from "../service/passkey";
import type { ReleaseList, Releases } from "../service/channel";
import { loadAhead, webPlatform, webReleases } from "../service/platform-web";
import { type SignInConfig, webSignIn } from "../sign-in-web";
import { t } from "../i18n";
import { StartPage, Step } from "../StartPage";
import { webPush } from "../push-web";
import { voices } from "../read-aloud-web";
import { shareMenu } from "../share/share-web";
import { speech } from "../speech-web";
import { start } from "./start";

interface ServiceConfig {
  /** Of the service's instances, asked in this order for one that answers. */
  addresses: readonly string[];
  /** The signed list, or for a test the releases themselves. */
  releases: Releases | ReleaseList;
  /** Where one can sign in. What is missing has no button. */
  signIn: Partial<SignInConfig>;
  /** `false` at an address that the page will not keep: a passkey made there opens nothing at the next one. */
  passkeys?: boolean;
}

export async function startWeb({ addresses, releases, signIn, passkeys = true }: ServiceConfig) {
  const page = new URL(String(await host.call("page.address")));
  const accounts = webSignIn(signIn, page, openDevice("sign-in"));
  const accepted = webReleases(releases, releaseValues);
  loadAhead(accepted);
  const setup = {
    addresses, accounts, platform: webPlatform(accepted, accounts.credential), device: vaultDevice, host: { readPdf, drawPdf, shrinkPicture, speech, voices, shareLink: await shareMenu(), guardClose, push: await webPush() },
    passkeys: passkeys ? passkeysOf(page.hostname) : undefined,
  };
  setCodeColors(workerColors);
  await start((appearance) => {
    effect(() => { if (deviceTrouble() === "full") notify(t("device.full"), "danger"); });
    return (
      <If when={deviceTrouble() === "outdated"} else={<Chat setup={setup} appearance={appearance} />}>
        <StartPage>
          <Step icon={icons.rotateCw} title={t("device.outdated")} text={t("device.outdatedText")}>
            <Button wide size="md" variant="primary" label={t("device.reload")} onPress={() => void host.call("page.reload")} />
          </Step>
        </StartPage>
      </If>
    );
  });
}
