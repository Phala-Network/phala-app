// The phone app with the real chat service. `scripts/stage-phone.mjs --service`
// writes the entry that calls it.
import * as chatHost from "chat-host";
import { PhoneLock } from "phone-host";
import { start } from "../nsh/chat/app/start";
import { Chat } from "../nsh/chat/Chat";
import { deviceValues, nativeVaultDevice } from "../nsh/chat/device-native";
import type { ReleaseList, Releases } from "../nsh/chat/service/channel";
import { nativePlatform, nativeReleases } from "../nsh/chat/service/platform-native";
import { phoneHost } from "./host";
import { phoneSignIn } from "./sign-in";

export async function startWithService({ addresses, releases }: { addresses: readonly string[]; releases: Releases | ReleaseList }) {
  const values = deviceValues(chatHost.ChatValues);
  const setup = {
    addresses, accounts: phoneSignIn(values), platform: nativePlatform(chatHost, nativeReleases(chatHost, releases)),
    device: nativeVaultDevice(values, chatHost), host: await phoneHost(),
  };
  await start((appearance) => <Chat setup={setup} appearance={appearance} />, PhoneLock);
}
