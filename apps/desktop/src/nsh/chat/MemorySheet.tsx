// What is remembered across chats, where the user reads and changes it.
import { effect, type InputRef, platform, Text, untracked, View } from "nsh";
import { Button, createRows, Field, Icon, IconButton, icons, LIT_QUIET, Muted, PressTarget, Sheet } from "../ui";
import { labels } from "../ui/labels";
import { notify } from "../ui/Notifications";
import { MAX_MEMORIES, MAX_MEMORY } from "./engine/memory";
import type { Memory } from "./engine/types";
import { sentences, t } from "./i18n";
import { MessageInput } from "./MessageInput";
import { lockAfter } from "./preferences";
import { SettingsState } from "./SettingsSheet";
import type { ChatStore } from "./store";

/** As one line, which is how a model reads it. */
const inOneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const made = (text: string): Memory => ({ id: crypto.randomUUID(), text, createdAt: Date.now() });

/** Each change is kept at once. The newest comes first, below the field that adds one. */
export function MemoryList(props: { store: ChatStore; /** How to keep what is written but not added or saved yet, too. */ finish?: (keep: () => void) => void }) {
  const { store } = props;
  const memories = () => store.settings().memories ?? [];
  const change = (next: readonly Memory[]) => store.engine.setMemory({ memories: [...next] });
  const { added, editing, edited } = store.memoryDraft;
  /** Its button gets the focus once it is there again. */
  let changed: string | undefined;
  let field: InputRef | undefined;
  const rows = createRows(() => memories().map(({ id }) => id).reverse());

  /** What is stored was not read yet. */
  const unknown = () => store.settingsState() !== "ready";
  const isFull = () => memories().length >= MAX_MEMORIES;
  const isKnown = (text: string, id?: string) => memories().some((memory) => memory.id !== id && memory.text === text);
  const add = () => {
    const text = inOneLine(added());
    if (!text || unknown() || isFull() || isKnown(text)) return;
    change([...memories(), made(text)]);
    added.set("");
    // The keyboard may still be composing a word, and NSH would keep showing it: end that, so the field shows that it is empty.
    field?.commitComposition();
  };
  const edit = ({ id, text }: Memory) => { edited.set(text); editing.set(id); };
  const end = (id: string) => { changed = id; editing.set(undefined); };
  const save = ({ id, text: before }: Memory) => {
    const text = inOneLine(edited());
    if (!text || unknown() || isKnown(text, id)) return;
    if (text === before) return end(id);
    // The service merges lists of things that only come and go, so a changed one is a new one, and new ones are last.
    const next = made(text);
    end(next.id);
    change([...memories().filter((memory) => memory.id !== id), next]);
  };
  const remove = (memory: Memory) => {
    if (memories().length > 1) rows.hold(memory.id);
    else if (platform.desktop) field?.focus();
    change(memories().filter(({ id }) => id !== memory.id));
    // A deleted id stays deleted, so it comes back as a new one.
    notify(t("memory.deleted", { text: memory.text }), "success", { label: t("common.undo"), onPress: () => {
      if (unknown()) return;
      if (isFull()) notify(t("memory.full", { count: MAX_MEMORIES }), "danger");
      else if (!isKnown(memory.text)) change([...memories(), { ...memory, id: crypto.randomUUID() }]);
    } });
  };
  // A reply or another device may take the entry away that is being changed.
  effect(() => {
    if (!editing() || memories().some(({ id }) => id === editing())) return;
    untracked(() => {
      editing.set(undefined);
      if (!added()) added.set(edited());
      notify(t("memory.gone", { text: inOneLine(edited()) }), "neutral");
    });
  });
  props.finish?.(() => {
    const memory = memories().find(({ id }) => id === editing());
    if (memory) save(memory);
    add();
  });
  const canLock = () => store.lock && lockAfter.value() !== "off";
  return (
    <View class="gap-4">
      <Muted text={t("memory.listAbout")} />
      <SettingsState store={store} />
      <View class="gap-2">
        <View class="flex-row items-end gap-2">
          <View class="min-w-0 flex-1">
            <Field ref={(node) => { field = node; }} label={t("memory.add")} placeholder={t("memory.example")} value={added()} maxLength={MAX_MEMORY} disabled={unknown() || isFull()} onChange={added.set} onSubmit={add} />
          </View>
          <Button size="md" label={t("common.add")} disabled={unknown() || !inOneLine(added()) || isFull() || isKnown(inOneLine(added()))} onPress={add} />
        </View>
        <If when={canLock() && added()}><Muted text={t("memory.lockWarning")} /></If>
        <If when={isFull()} else={<Twice shown={isKnown(inOneLine(added()))} />}><Muted text={t("memory.full", { count: MAX_MEMORIES })} /></If>
      </View>
      <If when={memories().length} else={<If when={!unknown()}><Muted text={t("memory.none")} /></If>}>
        <View role="group" accessibilityLabel={t("memory.list")}>
          <Each of={[...memories()].reverse()} key={({ id }) => id}>
            {(memory) => (
              <If when={editing() === memory().id} else={
                <View class="min-h-(--height-row) flex-row items-center gap-1 border-b border-border py-1.5 last:border-b-0">
                  <Text class="min-w-0 flex-1 select-text text-sm leading-5 text-foreground">{memory().text}</Text>
                  <IconButton ghost label={t("memory.edit", { text: memory().text })} icon={icons.pencil} disabled={unknown()} onPress={() => edit(memory())}
                    ref={(button) => {
                      rows.ref(() => memory().id)(button);
                      if (changed === memory().id) { changed = undefined; requestAnimationFrame(() => button.focus()); }
                    }} />
                  <IconButton ghost label={t("memory.delete", { text: memory().text })} icon={icons.trash} disabled={unknown()} onPress={() => remove(memory())} />
                </View>
              }>
                <View class="gap-2 border-b border-border py-3 last:border-b-0">
                  <View class="rounded-(--radius-group) border border-input bg-field focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/30">
                    <MessageInput autoFocus label={t("memory.edit", { text: memory().text })} value={edited()} maxLength={MAX_MEMORY} onChange={edited.set} onSubmit={() => save(memory())} />
                  </View>
                  <Twice shown={isKnown(inOneLine(edited()), memory().id)} />
                  <If when={canLock() && edited() !== memory().text}><Muted text={t("memory.lockWarning")} /></If>
                  <View class="flex-row justify-end gap-2">
                    <Button label={t("common.cancel")} onPress={() => end(memory().id)} />
                    <Button variant="primary" label={t("common.save")} disabled={unknown() || !inOneLine(edited()) || isKnown(inOneLine(edited()), memory().id)} onPress={() => save(memory())} />
                  </View>
                </View>
              </If>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

export function MemorySheet(props: { store: ChatStore; onClose: () => void }) {
  let keep = () => {};
  return (
    <Sheet open title={t("memory.list")} onClose={props.onClose} footer={<Button label={labels.done()} onPress={() => { keep(); props.onClose(); }} />}>
      <MemoryList store={props.store} finish={(how) => { keep = how; }} />
    </Sheet>
  );
}

function Twice(props: { shown: boolean }) {
  return <If when={props.shown}><Text role="alert" class="text-sm leading-5 text-destructive">{t("memory.twice")}</Text></If>;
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
