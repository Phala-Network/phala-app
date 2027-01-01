// Development and preview builds of the desktop app: Chat first, for now with
// sample replies, then the pages of `App.tsx`. Releases never use this entry.
import { askEntry, askWindow } from "./chat/AskWindow";
import { deviceValues, openNativeDevice } from "./chat/device-native";
import { chatHostCalls } from "./chat/host-native";
import { pdfReader } from "./chat/documents/pdf-native";
import { restorePreferences } from "./chat/preferences";
import { chatMenu } from "./chat/shortcuts";
import { nativeVoices } from "./chat/read-aloud-native";
import { nativeSpeech } from "./chat/speech-native";
import { ChatDemo, readChoices } from "./chat/demo/Demo";
import { appearance, report, restorePlace, saveAppearance } from "./session";
import { Home } from "./home/Home";
import { start } from "./shell";

const [{ model }, { ChatValues, LocalSpeech, LocalVoices, Microphone }, { readPdf, saveFile, shrinkPicture }] = await Promise.all([readChoices(), import("chat-host"), chatHostCalls(), restorePreferences(), restorePlace()]);
start({ menu: chatMenu, tray: askEntry, home: Home, view: (props) => (
  <ChatDemo model={model} active={props.active} show={props.show} host={{ askWindow, saveFile, readPdf: pdfReader(readPdf), shrinkPicture, speech: nativeSpeech(Microphone, LocalSpeech), voices: nativeVoices(LocalVoices), openDevice: openNativeDevice(deviceValues(ChatValues)) }} appearance={{ value: () => appearance() ?? "system", set: (value) => void saveAppearance(value).catch(report) }} />
) });
