// What Chat gets of the phone, for the demo and for the real service.
import { LocalSpeech, LocalVoices, Microphone } from "chat-host";
import { Camera, Share } from "nsh-extra";
import { PdfReader } from "pdf-reader";
import { PhoneClipboard, PhoneLock } from "phone-host";
import { pdfReader } from "../nsh/chat/documents/pdf-native";
import { nativeVoices } from "../nsh/chat/read-aloud-native";
import { nativeSpeech } from "../nsh/chat/speech-native";
import type { ChatHost } from "../nsh/chat/store";
import { incoming, shareFile } from "./files";

export const phoneHost = async (): Promise<Omit<ChatHost, "openDevice">> => ({
  incoming, saveFile: shareFile, copySecret: PhoneClipboard.copySecret, lock: PhoneLock, speech: nativeSpeech(Microphone, LocalSpeech), voices: nativeVoices(LocalVoices),
  readPdf: pdfReader((file, room) => PdfReader.read(file, room)),
  shrinkPicture: (file, side) => PdfReader.shrink(file, side),
  shareLink: await Share.available() ? async (url) => { await Share.show({ url }); } : undefined,
  takePhoto: await Camera.available() ? async (options) => (await Camera.takePhoto(options))?.file : undefined,
});
