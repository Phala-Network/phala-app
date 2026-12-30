// The chat's page and the ask window without the rest of the desktop app, for `ask.test.ts`. A menu stands in for the tray.
import { mount, setColorScheme } from "nsh";
import { Menu, Window } from "nsh/desktop";
import { askEntry, askWindow } from "./chat/AskWindow";
import { deviceChoice } from "./device-choice";
import { ChatDemo } from "./chat/demo/Demo";
import { Notifications } from "./ui/Notifications";

const appearance = deviceChoice("chat.appearance", ["system", "light", "dark"], setColorScheme);

mount(() => {
  const entry = askEntry(() => Window.get("main")?.focus());
  Menu.setApplicationMenu([{ label: "Tray", submenu: [{ ...entry(), shortcut: "mod+shift+u" }] }]);
  return <Window id="main">{() => <><ChatDemo host={{ askWindow }} model="" appearance={appearance} /><Notifications /></>}</Window>;
});
