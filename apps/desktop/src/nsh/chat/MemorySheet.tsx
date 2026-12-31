// What is remembered across chats, where the user reads and changes it.
import { signal, Text, View } from "nsh";
import { Button, Icon, icons, LIT_QUIET, PressTarget, Sheet, TextArea } from "../ui";
import { MAX_MEMORIES, MAX_MEMORY } from "./engine/memory";
import type { Memory } from "./engine/types";
import { sentences, t } from "./i18n";
import type { ChatStore } from "./store";

/** The list as text, one memory a line. */
export function MemorySheet(props: { store: ChatStore; onClose: () => void }) {
  const { store } = props;
  const memories = store.settings().memories ?? [];
  const text = signal(memories.map((memory) => memory.text).join("\n"));
  const lines = () => [...new Set(text().split("\n").map((line) => line.trim()).filter(Boolean))];
  const tooMuch = () => lines().length > MAX_MEMORIES || lines().some(({ length }) => length > MAX_MEMORY);
  const save = () => {
    store.engine.setMemory({ memories: lines().map((line): Memory => memories.find((memory) => memory.text === line) ?? { id: crypto.randomUUID(), text: line, createdAt: Date.now() }) }, memories);
    props.onClose();
  };
  return (
    <Sheet open title={t("memory.list")} onClose={props.onClose} footer={<>
      <Button label={t("common.cancel")} onPress={props.onClose} />
      <Button variant="primary" label={t("common.save")} disabled={tooMuch()} onPress={save} />
    </>}>
      <View class="gap-3">
        <Text class="text-sm text-muted-foreground">{t("memory.listAbout")}</Text>
        <TextArea tall label={t("memory.list")} placeholder={t("memory.example")} value={text()} onChange={text.set} />
        <If when={tooMuch()}><Text role="alert" class="text-sm text-destructive">{t("memory.tooMuch", { count: MAX_MEMORIES, length: MAX_MEMORY })}</Text></If>
      </View>
    </Sheet>
  );
}

/** Below a reply: what was kept of its question. */
export function Remembered(props: { texts: readonly string[]; onOpen: () => void }) {
  return (
    <If when={props.texts.length}>
      <PressTarget accessibilityLabel={sentences(t("memory.kept", { text: props.texts.join(" ") }), t("memory.open"))} onPress={props.onOpen} class={`-ml-2 min-h-8 pointer-coarse:min-h-(--touch) max-w-full flex-row items-center gap-1.5 self-start rounded-(--radius-control) px-2 py-1.5 ${LIT_QUIET}`}>
        <Icon source={icons.brain} size={14} muted />
        <Text class="min-w-0 shrink text-xs leading-4 text-muted-foreground">{t("memory.kept", { text: props.texts.join(" ") })}</Text>
      </PressTarget>
    </If>
  );
}
