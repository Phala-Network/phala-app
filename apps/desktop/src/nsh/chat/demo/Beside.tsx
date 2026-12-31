// The sample chat in an app that shows another page in its place now and then, for tests. A menu changes between them.
import { mount, setColorScheme, signal, Text } from "nsh";
import { Menu, Window } from "nsh/desktop";
import { deviceChoice } from "../../device-choice";
import { type AppPage, Around, type Surround } from "../surround";
import { ChatDemo } from "./Demo";

const appearance = deviceChoice("chat.appearance", ["system", "light", "dark"], setColorScheme);
const other: AppPage = { title: () => "Other", trailing: () => null, view: () => <Text>Another page</Text> };
const page = signal<AppPage | undefined>(undefined);
const none = () => {};
const app: Surround = {
  places: () => null, foot: () => null, page, onChat: () => page.set(undefined), onSettings: none, onUsage: none, attention: () => false, signIn: () => none, opened: () => none,
};

mount(() => {
  Menu.setApplicationMenu([{ label: "Pages", submenu: [{ label: "Change", shortcut: "mod+shift+u", onSelect: () => page.set(page() ? undefined : other) }] }]);
  return <Window id="main">{() => <Around.Provider value={app}><ChatDemo host={{}} model="" appearance={appearance} /></Around.Provider>}</Window>;
});
