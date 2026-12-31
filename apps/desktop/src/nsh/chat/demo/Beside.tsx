// The sample chat, told now and then that another page has its place, for tests. A menu changes
// between them. The chat stays drawn meanwhile, so what is gone is what it closed itself.
import { mount, setColorScheme, signal, Text, View } from "nsh";
import { Menu, Window } from "nsh/desktop";
import { deviceChoice } from "../../device-choice";
import { ChatDemo } from "./Demo";

const appearance = deviceChoice("chat.appearance", ["system", "light", "dark"], setColorScheme);
const active = signal(true);

mount(() => {
  Menu.setApplicationMenu([{ label: "Pages", submenu: [{ label: "Change", shortcut: "mod+shift+u", onSelect: () => active.set(!active()) }] }]);
  return (
    <Window id="main">
      {() => (
        <View class="flex-1">
          <ChatDemo host={{}} model="" appearance={appearance} active={active} />
          <If when={!active()}><Text>Another page</Text></If>
        </View>
      )}
    </Window>
  );
});
