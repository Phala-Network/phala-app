// The desktop app with the real chat service: Chat first, then the pages of
// `App.tsx`. scripts/chat-entry.mjs writes the entry that calls it.
import { askEntry } from "./chat/AskWindow";
import { Chat } from "./chat/Chat";
import { deviceValues, nativeVaultDevice, openNativeDevice } from "./chat/device-native";
import { pdfReader } from "./chat/documents/pdf-native";
import { restorePreferences } from "./chat/preferences";
import type { Releases } from "./chat/service/channel";
import { nativePlatform } from "./chat/service/platform-native";
import { chatMenu } from "./chat/shortcuts";
import { nativeSignIn } from "./chat/sign-in-native";
import { nativeVoices } from "./chat/read-aloud-native";
import { nativeSpeech } from "./chat/speech-native";
import { api, appearance, report, saveAppearance } from "./session";
import { start } from "./shell";

export async function startWithService({ address, releases }: { address: string; releases: Releases }) {
  const [host] = await Promise.all([import("chat-host"), restorePreferences()]);
  const values = deviceValues(host.ChatValues);
  // `api` is there once the window opens.
  const setup = () => {
    const { chatSignIn, readPdf, saveFile } = api;
    if (!chatSignIn) throw new Error("The chat needs the desktop app.");
    return {
      address, platform: nativePlatform(host, releases), device: nativeVaultDevice(values, host),
      accounts: nativeSignIn({ ...api, ...chatSignIn }, values),
      host: { saveFile, readPdf: readPdf && pdfReader(readPdf), speech: nativeSpeech(host.Microphone, host.LocalSpeech), voices: nativeVoices(host.LocalVoices), openDevice: openNativeDevice(values) },
    };
  };
  start({ menu: chatMenu, tray: askEntry, view: (props) => (
    <Chat setup={setup()} active={props.active} show={props.show} appearance={{ value: () => appearance() ?? "system", set: (value) => void saveAppearance(value).catch(report) }} />
  ) });
}
