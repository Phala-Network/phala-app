// Development and preview builds of the desktop app: Chat first, for now with
// sample replies, then the pages of `App.tsx`. Releases never use this entry.
import { openNativeDevice } from "./chat/device-native";
import { pdfReader } from "./chat/documents/pdf-native";
import { restoreLanguage } from "./chat/i18n";
import { chatMenu } from "./chat/shortcuts";
import { ChatDemo, readChoices } from "./chat/demo/Demo";
import { api, appearance, report, saveAppearance } from "./session";
import { start } from "./shell";

const [{ model }] = await Promise.all([readChoices(), restoreLanguage()]);
start({ menu: chatMenu, view: (props) => (
  <ChatDemo model={model} active={props.active} host={{ saveFile: api.saveFile, readPdf: api.readPdf && pdfReader(api.readPdf), openDevice: api.sealedValues && openNativeDevice(api.sealedValues) }} appearance={{ value: () => appearance() ?? "system", set: (value) => void saveAppearance(value).catch(report) }} />
) });
