// The chat page on its own, with sample replies: every platform runs it without an account.
import { colorScheme, mount, setColorScheme, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { icons, Segmented } from "../../ui";
import { ChatPage } from "../ChatPage";
import { createChatStore } from "../store";
import { mockTransport, type SampleCheck, sampleConversations } from "./mock";
import { samples } from "./samples";

function Pilot() {
  const check = signal<SampleCheck>("passes");
  const store = createChatStore({ transport: mockTransport({ check }), initial: sampleConversations() });
  store.engine.create();
  return (
    <ChatPage
      store={store}
      sample="Demo: sample replies, nothing is sent"
      suggestions={samples.map(({ prompt }) => prompt)}
      footer={() => (
        <View class="gap-3 border-t border-border p-3">
          <View class="gap-1.5">
            <Text class="text-xs text-muted-foreground">Demo: the hardware check</Text>
            <Segmented label="Demo: the hardware check" value={check()} options={[
              { value: "passes", label: "Passes" }, { value: "waits", label: "Waits" }, { value: "fails", label: "Fails" },
            ]} onChange={(value) => { check.set(value); void store.connect(); }} />
          </View>
          <View class="gap-1.5">
            <Text class="text-xs text-muted-foreground">Appearance</Text>
            <Segmented iconOnly label="Appearance" value={colorScheme()} onChange={setColorScheme} options={[
              { value: "light", label: "Light", icon: icons.sun }, { value: "dark", label: "Dark", icon: icons.moon },
            ]} />
          </View>
        </View>
      )}
    />
  );
}

mount(() => <Window id="main">{Pilot}</Window>);
