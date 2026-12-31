// The web app. scripts/stage-chat.mjs writes the entry that calls it with the settings of a service.
import { host } from "nsh";
import { Chat } from "../Chat";
import { setCodeColors } from "../code-colors";
import { workerColors } from "../code-colors-web";
import { openDevice, releaseValues, vaultDevice } from "../device-web";
import { readPdf } from "../documents/pdf-web";
import { shrinkPicture } from "../picture-web";
import { passkeysOf } from "../service/passkey";
import type { ReleaseList, Releases } from "../service/channel";
import { webPlatform, webReleases } from "../service/platform-web";
import { type SignInConfig, webSignIn } from "../sign-in-web";
import { voices } from "../read-aloud-web";
import { speech } from "../speech-web";
import { start } from "./start";

interface ServiceConfig {
  /** Of the service's instances, asked in this order for one that answers. */
  addresses: readonly string[];
  /** The signed list, or for a test the releases themselves. */
  releases: Releases | ReleaseList;
  signIn: SignInConfig;
}

export async function startWeb({ addresses, releases, signIn }: ServiceConfig) {
  const page = new URL(String(await host.call("page.address")));
  const accounts = webSignIn(signIn, page, openDevice("sign-in"));
  const setup = {
    addresses, accounts, platform: webPlatform(webReleases(releases, releaseValues), accounts.credential), device: vaultDevice, host: { readPdf, shrinkPicture, speech, voices },
    passkeys: passkeysOf(page.hostname),
  };
  setCodeColors(workerColors);
  await start((appearance) => <Chat setup={setup} appearance={appearance} />);
}
