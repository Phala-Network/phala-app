// The chat's page and the ask window without the rest of the desktop app, for the tests of both. A menu stands in for the tray, and a steady tone for the microphone, or nothing with the parameter `silent`.
import { host, mount, setColorScheme } from "nsh";
import { Menu, Window } from "nsh/desktop";
import { askEntry, askWindow } from "./chat/AskWindow";
import type { Speech } from "./chat/dictation";
import { deviceChoice } from "./device-choice";
import { ChatDemo } from "./chat/demo/Demo";
import { guardClose } from "./quit";
import { Notifications } from "./ui/Notifications";

const appearance = deviceChoice("chat.appearance", ["system", "light", "dark"], setColorScheme);

const speech: Speech = {
  async record({ level }) {
    const timer = setInterval(() => level(0.7), 100);
    const cancel = () => clearInterval(timer);
    return { cancel, stop: async () => { cancel(); return { type: "audio/wav", data: new Uint8Array(host.params.silent ? 0 : 1) }; } };
  },
};

mount(() => {
  const entry = askEntry(() => Window.get("main")?.focus());
  Menu.setApplicationMenu([{ label: "Tray", submenu: [{ ...entry(), shortcut: "mod+shift+u" }] }]);
  return <Window id="main">{() => <><ChatDemo host={{ askWindow, speech, guardClose }} model="" appearance={appearance} /><Notifications /></>}</Window>;
});
