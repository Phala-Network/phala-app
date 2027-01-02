import { announce, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { type ActionSection, ActionMenu, Button, Icon, icons, LIT_QUIET } from "../ui";
import { countText, t } from "./i18n";
import type { ChatStore } from "./store";
import type { Waiting } from "./unsent";

/** The proof is often there sooner, in milliseconds. Then the queue would only flash. */
const SOON = 500;

/** The messages that wait for the reply before them or for the proof of the connection, above the message field. */
export function Queue(props: { store: ChatStore }) {
  const { unsent } = props.store;
  const about = () => {
    const hold = unsent.hold();
    if (hold === "saving") return t("vault.codeMissing");
    if (hold) return hold === "images" || hold === "picture" || hold === "folder" ? t(`queue.${hold}`) : countText(`queue.${hold}`, unsent.queue().length);
    return unsent.writing() ? t("queue.next") : t(props.store.proving() ? "queue.proving" : "queue.due");
  };
  const shown = signal(false);
  effect(() => {
    if (!unsent.queue().length) return untracked(() => shown.set(false));
    const left = unsent.hold() || unsent.writing() || !(props.store.proving() || unsent.going()) ? 0 : SOON - unsent.waited();
    if (left <= 0) return untracked(() => shown.set(true));
    const timer = setTimeout(() => shown.set(true), left);
    return () => clearTimeout(timer);
  });
  return (
    <>
      <If when={unsent.pending().length}>
        <Scroll class="max-h-36 shrink">
          <Each of={unsent.pending()} key={({ id }) => id}>
            {(message) => <View class="flex-row items-center gap-2 rounded-(--radius-composer) bg-muted py-2 pl-4 pr-2">
              <Text role="status" class="text-xs text-warning">{t(message().missing ? "queue.missing" : "queue.checking")}</Text>
              <If when={!message().offered}>
                <If when={message().attachments.length}><Icon source={icons.paperclip} size={14} muted /></If>
                <Text class="min-w-0 flex-1 truncate text-sm text-foreground">{message().text || message().attachments.map(({ name }) => name).join(", ")}</Text>
              </If>
              <If when={message().missing}><Button size="xs" label={t("queue.takeBack")} onPress={() => unsent.takeBack(message().id)} /></If>
            </View>}
          </Each>
        </Scroll>
      </If>
      <If when={shown() && unsent.queue().length}>
        <View role="group" accessibilityLabel={t("queue.title")} class="rounded-(--radius-composer) bg-muted py-1.5">
          <View class="flex-row flex-wrap items-center gap-x-3 gap-y-1 py-1 pl-4 pr-2">
            <Text role="status" class="min-w-0 flex-1 basis-40 text-xs leading-4" classList={{ "text-warning": Boolean(unsent.hold()), "text-muted-foreground": !unsent.hold() }}>{about()}</Text>
            <If when={unsent.hold()}><Button size="xs" label={t("queue.go")} disabled={!props.store.ready() || unsent.hold() === "folder"} onPress={() => unsent.sendQueued()} /></If>
          </View>
          <Scroll class="max-h-36 shrink">
            <Each of={unsent.queue()} key={({ id }) => id}>
              {(item, index) => <Row store={props.store} item={item()} index={index()} count={unsent.queue().length} />}
            </Each>
          </Scroll>
        </View>
      </If>
    </>
  );
}

function Row(props: { store: ChatStore; item: Waiting; index: number; count: number }) {
  const { unsent } = props.store;
  const text = () => props.item.text.trim() || props.item.attachments.map(({ name }) => name).join(", ");
  const move = (step: number) => {
    unsent.moveQueued(props.item.id, step);
    announce(t("queue.place", { index: props.index + 1, count: props.count }));
  };
  const actions = (): readonly ActionSection[] => [
    { actions: [
      { label: unsent.writing() ? t("queue.stopAndSend") : t("queue.sendNow"), icon: icons.arrowUp, symbol: "arrow.up", disabled: !props.store.ready() || unsent.lacksFolder(props.item), onSelect: () => unsent.sendQueued(props.item.id) },
      { label: t("common.edit"), icon: icons.pencil, symbol: "pencil", onSelect: () => unsent.editing.set(props.item.id) },
      { label: t("queue.up"), icon: icons.chevronUp, symbol: "chevron.up", disabled: props.index === 0, onSelect: () => move(-1) },
      { label: t("queue.down"), icon: icons.chevronDown, symbol: "chevron.down", disabled: props.index === props.count - 1, onSelect: () => move(1) },
    ] },
    { actions: [{ label: t("queue.remove"), icon: icons.trash, symbol: "trash", destructive: true, onSelect: () => unsent.removeQueued(props.item.id) }] },
  ];
  return (
    <View class="min-h-9 flex-row items-center gap-2 pl-4 pr-1.5" classList={{ "opacity-50": unsent.editing() === props.item.id }}>
      <If when={props.item.attachments.length}><Icon source={icons.paperclip} size={14} muted /></If>
      <Text class="min-w-0 flex-1 truncate text-sm text-foreground">{text().replace(/\s+/g, " ")}</Text>
      <ActionMenu placement="top" align="end" label={t("queue.options", { text: text() })} sections={actions()}
        class={`size-(--height-icon) pointer-coarse:size-(--touch) shrink-0 items-center justify-center rounded-(--radius-icon) ${LIT_QUIET} focus-visible:ring-2 focus-visible:ring-ring aria-expanded:bg-foreground/8`}>
        <Icon source={icons.ellipsis} />
      </ActionMenu>
    </View>
  );
}
