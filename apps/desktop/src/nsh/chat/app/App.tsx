// The web app. scripts/stage-chat.mjs writes the entry that calls it with the settings of a service.
import { host } from "nsh";
import { Chat } from "../Chat";
import { openDevice, vaultDevice } from "../device-web";
import { readPdf } from "../documents/pdf-web";
import { passkeysOf } from "../service/passkey";
import type { Releases } from "../service/channel";
import { webPlatform } from "../service/platform-web";
import { type SignInConfig, webSignIn } from "../sign-in-web";
import { voices } from "../read-aloud-web";
import { speech } from "../speech-web";
import { start } from "./start";

export interface ServiceConfig {
  address: string;
  releases: Releases;
  signIn: SignInConfig;
}

export async function startWeb({ address, releases, signIn }: ServiceConfig) {
  const page = new URL(String(await host.call("page.address")));
  const accounts = webSignIn(signIn, page, openDevice("sign-in"));
  const setup = {
    address, accounts, platform: webPlatform(releases, accounts.credential), device: vaultDevice, host: { readPdf, openDevice, speech, voices },
    passkeys: passkeysOf(page.hostname),
  };
  await start((appearance) => <Chat setup={setup} appearance={appearance} />);
}
