// The desktop app with the real chat service: Chat first, then the pages of
// `App.tsx`. scripts/chat-entry.mjs writes the entry that calls it.
import { ServiceError } from "../shared/lib/error-message";
import { askEntry, askWindow } from "./chat/AskWindow";
import { nativeFolders } from "./chat/package/folder-read";
import { Chat } from "./chat/Chat";
import { deviceValues, nativeVaultDevice } from "./chat/device-native";
import { pdfReader } from "./chat/documents/pdf-native";
import { restorePreferences } from "./chat/preferences";
import type { ReleaseList, Releases } from "./chat/service/channel";
import { nativePlatform, nativeReleases } from "./chat/service/platform-native";
import { chatMenu } from "./chat/shortcuts";
import { nativeSignIn } from "./chat/sign-in-native";
import { nativeVoices } from "./chat/read-aloud-native";
import { nativeSpeech } from "./chat/speech-native";
import { api, appearance, report, restorePlace, saveAppearance } from "./session";
import { Home } from "./home/Home";
import { start } from "./shell";

export async function startWithService({ addresses, releases }: { addresses: readonly string[]; releases: Releases | ReleaseList }) {
  const [host] = await Promise.all([import("chat-host"), restorePreferences(), restorePlace()]);
  const values = deviceValues(host.ChatValues);
  const platform = nativePlatform(host, nativeReleases(host, releases));
  // One for as long as the app runs: it knows what is being written, and the keys that no key store takes.
  const folders = nativeFolders(host);
  const device = nativeVaultDevice(values, host, folders);
  // `api` is there once the window opens.
  const setup = () => {
    const { chatSignIn, readPdf, saveFile, shrinkPicture } = api;
    if (!chatSignIn) throw new Error("The chat needs the desktop app.");
    return {
      addresses, platform, device,
      accounts: nativeSignIn({ ...api, ...chatSignIn, answerLost: (error) => error instanceof ServiceError && error.code?.code === "accountAnswerLost" }, values),
      host: { folders, askWindow, saveFile, copySecret: (text: string) => api.copyText(text, true), readPdf: readPdf && pdfReader(readPdf), shrinkPicture, speech: nativeSpeech(host.Microphone, host.LocalSpeech), voices: nativeVoices(host.LocalVoices) },
    };
  };
  start({ menu: chatMenu, tray: askEntry, home: Home, view: (props) => (
    <Chat setup={setup()} active={props.active} show={props.show} appearance={{ value: () => appearance() ?? "system", set: (value) => void saveAppearance(value).catch(report) }} />
  ) });
}
