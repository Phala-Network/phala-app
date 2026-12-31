// The demo of the phone app: Chat with sample data, and what the phone itself
// does from ext/phone-host. It has no proxy. `service.tsx` has the real one.
import { ChatValues } from "chat-host";
import { PhoneLock } from "phone-host";
import { deviceValues, openNativeDevice } from "./src/nsh/chat/device-native";
import { start } from "./src/nsh/chat/app/start";
import { ChatDemo, readChoices } from "./src/nsh/chat/demo/Demo";
import { phoneHost } from "./src/phone/host";

const host = { ...await phoneHost(), openDevice: openNativeDevice(deviceValues(ChatValues)) };
const { model } = await readChoices();
await start((appearance) => <ChatDemo host={host} model={model} appearance={appearance} />, PhoneLock);
