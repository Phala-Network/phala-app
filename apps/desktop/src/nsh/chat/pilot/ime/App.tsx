// A probe for longbridge/nsh#8498: what Send reads while a word is still being composed.
import { mount, signal, Text, View } from "nsh";
import { createRichEditor, Input, RichEditor } from "nsh/base";
import { Window } from "nsh/desktop";

function Probe() {
  const editor = createRichEditor({});
  const text = signal("");
  const sent = signal({ rich: "", input: "" });
  return (
    <View class="flex-1 gap-4 bg-white p-4 pt-16">
      <RichEditor editor={editor} accessibilityLabel="Rich field" class="min-h-11 border border-neutral-400 p-2" />
      <View role="button" accessibilityLabel="Send rich" class="h-11 justify-center bg-neutral-200 px-3" onPress={() => {
        sent.update((last) => ({ ...last, rich: editor.getText() }));
        editor.setContent("");
      }}><Text>Send rich</Text></View>
      <Text>{`rich sent [${sent().rich}]`}</Text>
      <Input multiline accessibilityLabel="Input field" class="h-11 border border-neutral-400 p-2" value={text()} onChange={({ value }) => text.set(value)} />
      <View role="button" accessibilityLabel="Send input" class="h-11 justify-center bg-neutral-200 px-3" onPress={() => {
        sent.update((last) => ({ ...last, input: text() }));
        text.set("");
      }}><Text>Send input</Text></View>
      <Text>{`input sent [${sent().input}]`}</Text>
      <Text>{`input holds [${text()}]`}</Text>
    </View>
  );
}

mount(() => <Window id="main">{Probe}</Window>);
