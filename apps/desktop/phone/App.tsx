// The phone app: Chat, the account, settings and verification, with what the
// phone itself does from ext/phone-host. It has no proxy.
import { ChatValues, LocalSpeech, LocalVoices, Microphone } from "chat-host";
import { Camera } from "nsh-extra";
import { PdfReader } from "pdf-reader";
import { PhoneClipboard, PhoneLock } from "phone-host";
import { deviceValues, openNativeDevice } from "./src/nsh/chat/device-native";
import { pdfReader } from "./src/nsh/chat/documents/pdf-native";
import { nativeVoices } from "./src/nsh/chat/read-aloud-native";
import { start } from "./src/nsh/chat/app/start";
import { nativeSpeech } from "./src/nsh/chat/speech-native";
import { ChatDemo, readChoices } from "./src/nsh/chat/demo/Demo";
import type { ChatHost } from "./src/nsh/chat/store";
import { incoming, shareFile } from "./src/phone/files";

const host: ChatHost = {
  openDevice: openNativeDevice(deviceValues(ChatValues)), incoming, saveFile: shareFile, copySecret: PhoneClipboard.copySecret, lock: PhoneLock, speech: nativeSpeech(Microphone, LocalSpeech), voices: nativeVoices(LocalVoices),
  readPdf: pdfReader((file, room) => PdfReader.read(file, room)),
  shrinkPicture: (file, side) => PdfReader.shrink(file, side),
  takePhoto: await Camera.available() ? async (options) => (await Camera.takePhoto(options))?.file : undefined,
};
const { model } = await readChoices();
await start((appearance) => <ChatDemo host={host} model={model} appearance={appearance} />, PhoneLock);
